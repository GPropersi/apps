package app

import (
	"strings"
	"testing"
	"time"
)

// sentList returns the body of GET /api/birthdays/sent as a trimmed string.
func (hn *harness) sentList(as string) string {
	hn.t.Helper()
	rec := hn.as(as, "GET", "/api/birthdays/sent", "")
	if rec.Code != 200 {
		hn.t.Fatalf("sent list = %d %s", rec.Code, rec.Body.String())
	}
	return strings.TrimSpace(rec.Body.String())
}

func TestSentListEmptyIsArray(t *testing.T) {
	hn := newHarness(t)
	if got := hn.sentList(alice); got != `{"batches":[]}` {
		t.Errorf("body = %s", got)
	}
}

func TestSentListNewestFirstOnlyViewersOwnWithCounts(t *testing.T) {
	hn := newHarness(t)
	hn.stepClock()
	a := hn.viewerOf(alice)
	b := hn.viewerOf(bob)
	hn.viewerOf(carol)
	d1 := hn.create(alice, sam)
	d2 := hn.create(alice, sam)
	e1 := hn.create(bob, sam)
	hn.send(a, sendBody(bob, false, d1.ID))
	hn.send(a, sendBody(carol, true, d1.ID, d2.ID))
	hn.send(b, sendBody(alice, false, e1.ID))
	want := `{"batches":[` +
		`{"id":2,"email":"` + carol + `","link":true,"created_at":"2026-03-04T05:02:00Z","count":2},` +
		`{"id":1,"email":"` + bob + `","link":false,"created_at":"2026-03-04T05:01:00Z","count":1}]}`
	if got := hn.sentList(alice); got != want {
		t.Errorf("alice list\n got %s\nwant %s", got, want)
	}
	wantBob := `{"batches":[{"id":3,"email":"` + alice + `","link":false,"created_at":"2026-03-04T05:03:00Z","count":1}]}`
	if got := hn.sentList(bob); got != wantBob {
		t.Errorf("bob list\n got %s\nwant %s", got, wantBob)
	}
	if got := hn.sentList(carol); got != `{"batches":[]}` {
		t.Errorf("a recipient sees the batch in their sent list: %s", got)
	}
}

func TestCancelSent(t *testing.T) {
	hn := newHarness(t)
	hn.stepClock()
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	hn.send(a, sendBody(bob, false, d.ID))
	hn.send(a, sendBody(bob, false, d.ID))
	hn.wantStatus(hn.as(bob, "DELETE", "/api/birthdays/sent/1", ""), 404, "batch_not_found") // another sender's
	if len(hn.store.sendBatches) != 2 {
		t.Fatalf("another sender's cancel removed a batch: %d left", len(hn.store.sendBatches))
	}
	hn.wantStatus(hn.as(alice, "DELETE", "/api/birthdays/sent/1", ""), 204, "")
	if len(hn.store.sendBatches) != 1 || hn.store.sendBatches[0].ID != 2 {
		t.Fatalf("batches after cancel: %+v", hn.store.sendBatches)
	}
	for _, it := range hn.store.sendItems {
		if it.BatchID == 1 {
			t.Fatalf("the cancelled batch's item survived: %+v", it)
		}
	}
	if len(hn.store.sendItems) != 1 {
		t.Fatalf("items = %d, want the other batch's 1", len(hn.store.sendItems))
	}
	for _, id := range []string{"1", "99", "abc", "0", "-1", "1x", "+2", "99999999999999999999"} { // cancelled twice, missing, malformed
		hn.wantStatus(hn.as(alice, "DELETE", "/api/birthdays/sent/"+id, ""), 404, "batch_not_found")
	}
	if len(hn.store.sendBatches) != 1 {
		t.Fatalf("a refused cancel removed a batch")
	}
}

// TestSendRouteIsNotRegistered: master Step 2 deletes this test when it registers POST /api/birthdays/send.
func TestSendRouteIsNotRegistered(t *testing.T) {
	hn := newHarness(t)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	rec := hn.as(alice, "POST", "/api/birthdays/send", sendBody(bob, false, d.ID))
	if rec.Code != 404 && rec.Code != 405 {
		t.Errorf("POST /api/birthdays/send = %d, want 404 or 405", rec.Code)
	}
	hn.nothingSent()
}

func TestSendHTTPStatusLogsUnknownCode(t *testing.T) {
	hn := newHarness(t)
	if got := hn.srv.sendHTTPStatus(sendResult{code: "brand_new_code"}); got != 500 {
		t.Errorf("unknown code = %d, want 500", got)
	}
	if logs := hn.logs.String(); !strings.Contains(logs, "level=ERROR") || !strings.Contains(logs, "brand_new_code") {
		t.Errorf("unknown code not logged: %s", logs)
	}
	before := len(hn.logs.String())
	if got := hn.srv.sendHTTPStatus(sendResult{code: sendSelf}); got != 400 {
		t.Errorf("self_send = %d", got)
	}
	if got := hn.srv.sendHTTPStatus(sendResult{batchID: 1}); got != 201 {
		t.Errorf("created = %d", got)
	}
	if len(hn.logs.String()) != before {
		t.Errorf("a known code was logged: %s", hn.logs.String())
	}
}

func TestSendAndRecipientSearchBudgetsAreIndependent(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	hn := newHarness(t)
	hn.srv.Now = func() time.Time { return now }
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	for i := 0; i < memberSearchLimit; i++ { // typing in the picker never spends send budget
		if rec := recipientsAs(hn, alice, "bo"); rec.Code != 200 {
			t.Fatalf("search %d = %d", i+1, rec.Code)
		}
	}
	if rec := recipientsAs(hn, alice, "bo"); rec.Code != 429 {
		t.Fatalf("61st search = %d", rec.Code)
	}
	for i := 0; i < sendCopiesLimit; i++ {
		if res := hn.send(a, sendBody(bob, false, d.ID)); res.code == sendRateLimited {
			t.Fatalf("send %d rate limited by the picker budget", i+1)
		}
	}
	if res := hn.send(a, sendBody(bob, false, d.ID)); res.code != sendRateLimited {
		t.Fatalf("11th send code %q", res.code)
	}
	// and the other way, inside one fresh window (no clock jump between): 59 searches, an exhausted send budget, then
	// exactly one search is left, so sends spent no picker budget.
	now = now.Add(memberSearchWindow + time.Second)
	for i := 0; i < memberSearchLimit-1; i++ {
		if rec := recipientsAs(hn, alice, "bo"); rec.Code != 200 {
			t.Fatalf("search %d = %d", i+1, rec.Code)
		}
	}
	for i := 0; i < sendCopiesLimit; i++ {
		hn.send(a, sendBody(bob, false, d.ID))
	}
	hn.wantSend(a, sendBody(bob, false, d.ID), sendRateLimited)
	if rec := recipientsAs(hn, alice, "bo"); rec.Code != 200 {
		t.Fatalf("60th search after send exhaustion = %d", rec.Code)
	}
	if rec := recipientsAs(hn, alice, "bo"); rec.Code != 429 {
		t.Fatalf("61st search = %d, want 429", rec.Code)
	}
}
