package app

import (
	"slices"
	"strings"
	"testing"
)

// incomingList returns the body of GET /api/birthdays/incoming as a trimmed string.
func (hn *harness) incomingList(as string) string {
	hn.t.Helper()
	rec := hn.as(as, "GET", "/api/birthdays/incoming", "")
	if rec.Code != 200 {
		hn.t.Fatalf("incoming list = %d %s", rec.Code, rec.Body.String())
	}
	return strings.TrimSpace(rec.Body.String())
}

const noYear = `{"name":"Pat Lee","month":3,"day":9}`

func TestIncomingListEmptyIsArray(t *testing.T) {
	hn := newHarness(t)
	if got := hn.incomingList(alice); got != `{"batches":[]}` {
		t.Errorf("body = %s", got)
	}
}

func TestIncomingListExactBodies(t *testing.T) {
	hn := newHarness(t)
	hn.stepClock()
	a := hn.viewerOf(alice)
	b := hn.viewerOf(bob)
	c := hn.viewerOf(carol)
	d1 := hn.create(alice, sam)
	d2 := hn.create(alice, noYear)
	e1 := hn.create(bob, sam)
	f1 := hn.create(carol, sam)
	hn.send(a, sendBody(carol, true, d1.ID, d2.ID)) // batch 1
	hn.send(b, sendBody(carol, false, e1.ID))       // batch 2
	hn.send(a, sendBody(bob, false, d1.ID))         // batch 3: bob's, not carol's
	hn.send(c, sendBody(alice, false, f1.ID))       // batch 4: carol sent it, so not in carol's list
	want := `{"batches":[` +
		`{"id":2,"sender_email":"` + bob + `","link":false,"created_at":"2026-03-04T05:02:00Z","items":[` +
		`{"id":3,"name":"Sam Rivera","month":11,"day":21,"year":1990,"yearly":true,"kind_name":"Birthday"}]},` +
		`{"id":1,"sender_email":"` + alice + `","link":true,"created_at":"2026-03-04T05:01:00Z","items":[` +
		`{"id":1,"name":"Sam Rivera","month":11,"day":21,"year":1990,"yearly":true,"kind_name":"Birthday"},` +
		`{"id":2,"name":"Pat Lee","month":3,"day":9,"year":null,"yearly":true,"kind_name":"Birthday"}]}]}`
	if got := hn.incomingList(carol); got != want {
		t.Errorf("carol list\n got %s\nwant %s", got, want)
	}
	if got := hn.incomingList(bob); !strings.Contains(got, `"id":3`) || strings.Contains(got, `"id":1,"sender`) {
		t.Errorf("bob list = %s", got)
	}
}

func TestIncomingListStoreFailureIs500(t *testing.T) {
	hn := newHarness(t)
	hn.viewerOf(alice)
	hn.store.failListIncoming = errBoom
	hn.wantStatus(hn.as(alice, "GET", "/api/birthdays/incoming", ""), 500, "internal")
	if !strings.Contains(hn.logs.String(), "level=ERROR") || !strings.Contains(hn.logs.String(), "list incoming batches") {
		t.Errorf("failure not logged: %s", hn.logs.String())
	}
}

func TestIncomingListItemsReadFailureIs500(t *testing.T) {
	hn := newHarness(t)
	hn.viewerOf(alice)
	hn.store.failListIncomingItems = errBoom
	hn.wantStatus(hn.as(alice, "GET", "/api/birthdays/incoming", ""), 500, "internal")
	if !strings.Contains(hn.logs.String(), "level=ERROR") || !strings.Contains(hn.logs.String(), "list incoming items") {
		t.Errorf("failure not logged: %s", hn.logs.String())
	}
}

func TestIncomingListOmitsBatchAnsweredBetweenTheReads(t *testing.T) {
	hn := newHarness(t)
	hn.stepClock()
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	hn.send(a, sendBody(bob, false, d.ID))
	hn.send(a, sendBody(bob, false, d.ID))
	hn.store.afterListIncomingBatches = &batchHook{fn: func(st *fakeStore) { st.removeBatch(2) }}
	got := hn.incomingList(bob)
	if strings.Contains(got, `"items":[]`) || strings.Contains(got, `"id":2`) || !strings.Contains(got, `"id":1`) {
		t.Errorf("list = %s", got)
	}
	if !hn.store.afterListIncomingBatches.fired {
		t.Fatal("hook never ran")
	}
}

func TestDeclineIncoming(t *testing.T) {
	hn := newHarness(t)
	hn.stepClock()
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	hn.viewerOf(carol)
	d := hn.create(alice, sam)
	hn.send(a, sendBody(bob, false, d.ID))   // 1
	hn.send(a, sendBody(carol, false, d.ID)) // 2
	hn.send(a, sendBody(bob, false, d.ID))   // 3
	var log []string
	hn.store.lockLog = &log
	hn.wantStatus(hn.as(carol, "POST", "/api/birthdays/incoming/1/decline", ""), 404, "batch_not_found") // another recipient's
	hn.wantStatus(hn.as(alice, "POST", "/api/birthdays/incoming/1/decline", ""), 404, "batch_not_found") // the sender's own
	if len(hn.store.sendBatches) != 3 {
		t.Fatalf("a refused decline removed a batch: %d left", len(hn.store.sendBatches))
	}
	log = nil
	hn.wantStatus(hn.as(bob, "POST", "/api/birthdays/incoming/1/decline", ""), 204, "")
	if !slices.Equal(log, []string{"lock-batch:1"}) {
		t.Errorf("lock log = %v, want the batch lock before the delete", log)
	}
	ids := []int64{}
	for _, b := range hn.store.sendBatches {
		ids = append(ids, b.ID)
	}
	if !slices.Equal(ids, []int64{2, 3}) {
		t.Fatalf("batches after decline: %v", ids)
	}
	if len(hn.store.sendItems) != 2 {
		t.Fatalf("items = %d, want the other two batches' 2", len(hn.store.sendItems))
	}
	for _, id := range []string{"1", "99", "abc", "0", "-1", "1x", "+2", "+3", "03", "99999999999999999999"} { // declined twice, missing, malformed (+3 and 03 name a real batch)
		hn.wantStatus(hn.as(bob, "POST", "/api/birthdays/incoming/"+id+"/decline", ""), 404, "batch_not_found")
	}
	if len(hn.store.sendBatches) != 2 {
		t.Fatalf("a refused decline removed a batch")
	}
}

func TestDeclineAndCancelExcludeEachOther(t *testing.T) {
	hn := newHarness(t)
	hn.stepClock()
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	hn.send(a, sendBody(bob, false, d.ID))
	hn.send(a, sendBody(bob, false, d.ID))
	hn.wantStatus(hn.as(alice, "DELETE", "/api/birthdays/sent/1", ""), 204, "")
	hn.wantStatus(hn.as(bob, "POST", "/api/birthdays/incoming/1/decline", ""), 404, "batch_not_found") // decline after cancel
	hn.wantStatus(hn.as(bob, "POST", "/api/birthdays/incoming/2/decline", ""), 204, "")
	hn.wantStatus(hn.as(alice, "DELETE", "/api/birthdays/sent/2", ""), 404, "batch_not_found") // cancel after decline
}

func TestDeclineLosingToCancelAtTheLockChangesNothing(t *testing.T) {
	hn := newHarness(t)
	hn.stepClock()
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	hn.send(a, sendBody(bob, false, d.ID))
	hn.send(a, sendBody(bob, false, d.ID))
	// a cancel commits first: it removes the batch from the committed store and from the transaction's view
	hn.store.onLockBatch = &batchHook{fn: func(st *fakeStore) { st.removeBatch(1); hn.store.removeBatch(1) }}
	hn.wantStatus(hn.as(bob, "POST", "/api/birthdays/incoming/1/decline", ""), 404, "batch_not_found")
	if !hn.store.onLockBatch.fired {
		t.Fatal("hook never ran")
	}
	if len(hn.store.sendBatches) != 1 || hn.store.sendBatches[0].ID != 2 || len(hn.store.sendItems) != 1 {
		t.Fatalf("a lost decline changed more than the cancel: %+v, %d items", hn.store.sendBatches, len(hn.store.sendItems))
	}
}

func TestDeclineStoreFailureIs500AndKeepsTheBatch(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	hn.send(a, sendBody(bob, false, d.ID))
	hn.store.failDeleteIncoming = errBoom
	hn.wantStatus(hn.as(bob, "POST", "/api/birthdays/incoming/1/decline", ""), 500, "internal")
	if len(hn.store.sendBatches) != 1 || len(hn.store.sendItems) != 1 {
		t.Fatalf("a failed decline changed state")
	}
}

func TestSentStoreFailuresAre500AndLogged(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	hn.send(a, sendBody(bob, false, d.ID))
	hn.store.failListSent = errBoom
	hn.wantStatus(hn.as(alice, "GET", "/api/birthdays/sent", ""), 500, "internal")
	if !strings.Contains(hn.logs.String(), "list sent") {
		t.Errorf("list failure not logged: %s", hn.logs.String())
	}
	hn.store.failDeleteSent = errBoom
	hn.wantStatus(hn.as(alice, "DELETE", "/api/birthdays/sent/1", ""), 500, "internal")
	if !strings.Contains(hn.logs.String(), "cancel sent") {
		t.Errorf("cancel failure not logged: %s", hn.logs.String())
	}
	if len(hn.store.sendBatches) != 1 {
		t.Fatalf("a failed cancel removed the batch")
	}
}
