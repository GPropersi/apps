package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

const dan = "dan@example.test"

func (hn *harness) viewerOf(email string) viewer {
	hn.t.Helper()
	u, err := hn.store.UpsertUser(context.Background(), email)
	if err != nil {
		hn.t.Fatal(err)
	}
	return viewer{email: email, user: u}
}

func sendBody(email string, link bool, ids ...int64) string {
	e, _ := json.Marshal(email)
	return fmt.Sprintf(`{"ids":%s,"email":%s,"link":%t}`, idsJSON(ids...), e, link)
}

func (hn *harness) send(v viewer, body string) sendResult {
	hn.t.Helper()
	res, err := hn.srv.sendCopies(context.Background(), v, []byte(body))
	if err != nil {
		hn.t.Fatalf("sendCopies: %v", err)
	}
	return res
}

func (hn *harness) wantSend(v viewer, body, code string) sendResult {
	hn.t.Helper()
	res := hn.send(v, body)
	if res.code != code {
		hn.t.Fatalf("code %q, want %q (body %s)", res.code, code, body)
	}
	return res
}

// nothingSent asserts no batch, item or group exists and every date still has no group.
func (hn *harness) nothingSent() {
	hn.t.Helper()
	if len(hn.store.sendBatches) != 0 || len(hn.store.sendItems) != 0 || len(hn.store.linkGroups) != 0 {
		hn.t.Fatalf("left state: %d batches, %d items, %d groups", len(hn.store.sendBatches), len(hn.store.sendItems), len(hn.store.linkGroups))
	}
	for _, b := range hn.store.birthdays {
		if b.LinkGroupID != 0 {
			hn.t.Fatalf("date %d got group %d", b.ID, b.LinkGroupID)
		}
	}
}

// stepClock makes the server clock advance 10 s per call, so a long run of sends never meets the send limiter.
func (hn *harness) stepClock() {
	now := time.Unix(1_800_000_000, 0)
	var mu sync.Mutex
	hn.srv.Now = func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		now = now.Add(10 * time.Second)
		return now
	}
}

func (hn *harness) groupOf(id int64) int64 {
	b, _ := hn.store.birthdayByID(id)
	return b.LinkGroupID
}

func TestSendBodyShapeIsEmpty(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	for _, body := range []string{
		``, `{`, `[]`, `null`,
		`{"email":"bob@example.test","link":true}`,
		`{"ids":null,"email":"bob@example.test","link":true}`,
		`{"ids":[],"email":"bob@example.test","link":true}`,
		`{"ids":"1","email":"bob@example.test","link":true}`,
		fmt.Sprintf(`{"ids":["%d"],"email":"bob@example.test","link":true}`, d.ID),
		fmt.Sprintf(`{"ids":[%d,null],"email":"bob@example.test","link":true}`, d.ID),
		fmt.Sprintf(`{"ids":[%d.5],"email":"bob@example.test","link":true}`, d.ID),
		fmt.Sprintf(`{"ids":[%d],"link":true}`, d.ID),
		fmt.Sprintf(`{"ids":[%d],"email":null,"link":true}`, d.ID),
		fmt.Sprintf(`{"ids":[%d],"email":5,"link":true}`, d.ID),
		fmt.Sprintf(`{"ids":[%d],"email":"bob@example.test"}`, d.ID),
		fmt.Sprintf(`{"ids":[%d],"email":"bob@example.test","link":"yes"}`, d.ID),
		fmt.Sprintf(`{"ids":[%d],"email":"bob@example.test","link":null}`, d.ID),
	} {
		hn.wantSend(a, body, sendEmpty)
	}
	hn.nothingSent()
}

func TestSendIDCountLimit(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	over := make([]int64, maxBulkIDs+1)
	for i := range over {
		over[i] = int64(i + 1)
	}
	hn.wantSend(a, sendBody(bob, false, over...), sendTooManyIDs)
	hn.wantSend(a, sendBody(bob, false, over[:maxBulkIDs]...), sendNotFound) // 500 passes the count check
}

func TestSendRefusalsBeforeLimiterConsumeNoBudget(t *testing.T) {
	hn := newHarness(t)
	hn.srv.Now = func() time.Time { return time.Unix(1_800_000_000, 0) }
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	mine := hn.create(alice, sam)
	sharedToMe := hn.create(bob, sam)
	hn.share(bob, sharedToMe.ID, alice)
	over := make([]int64, maxBulkIDs+1)
	for i := range over {
		over[i] = int64(i + 1)
	}
	cases := []struct{ body, code string }{
		{``, sendEmpty},
		{`{"ids":[1]}`, sendEmpty},
		{sendBody(bob, true, over...), sendTooManyIDs},
		{sendBody("nope", true, mine.ID), sendInvalidEmail},
		{sendBody("a\u0000@example.test", true, mine.ID), sendInvalidEmail},
		{sendBody("é@example.test", true, mine.ID), sendInvalidEmail},
		{sendBody(alice, true, mine.ID), sendSelf},
		{sendBody("  ALICE@example.test ", true, mine.ID), sendSelf},
		{sendBody(bob, true, mine.ID, 99999), sendNotFound},
		{sendBody(bob, true, sharedToMe.ID), sendNotOwned},
		{sendBody("ghost@example.test", true, 99999), sendNotFound}, // missing id before any recipient lookup
	}
	for _, c := range cases {
		hn.wantSend(a, c.body, c.code)
	}
	// None of the above was charged: the whole budget of ten is still there.
	for i := 0; i < sendCopiesLimit; i++ {
		if _, ok := hn.srv.sendLimit().Allow(alice); !ok {
			t.Fatalf("budget already spent after %d probes", i)
		}
	}
	if _, ok := hn.srv.sendLimit().Allow(alice); ok {
		t.Fatal("the 11th probe passed")
	}
	hn.nothingSent()
}

func TestSendNotFoundWinsOverNotOwned(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	foreign := hn.create(carol, sam)
	shared := hn.create(bob, sam)
	hn.share(bob, shared.ID, alice)
	hn.wantSend(a, sendBody(bob, false, foreign.ID, shared.ID), sendNotFound)
	hn.wantSend(a, sendBody(bob, false, 0, shared.ID), sendNotFound)
	hn.wantSend(a, sendBody(bob, false, shared.ID), sendNotOwned)
	hn.nothingSent()
}

func TestSendUnknownRecipient(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	d := hn.create(alice, sam)
	hn.wantSend(a, sendBody("ghost@example.test", false, d.ID), sendUnknownRecipient)
	hn.nothingSent()
}

func TestSendStatusTable(t *testing.T) {
	for _, c := range []struct {
		res  sendResult
		want int
	}{
		{sendResult{code: sendEmpty}, 400}, {sendResult{code: sendTooManyIDs}, 400}, {sendResult{code: sendInvalidEmail}, 400},
		{sendResult{code: sendSelf}, 400}, {sendResult{code: sendNotOwned}, 400},
		{sendResult{code: sendNotFound}, 404}, {sendResult{code: sendUnknownRecipient}, 404},
		{sendResult{code: sendPendingPair}, 409}, {sendResult{code: sendPendingTotal}, 409},
		{sendResult{code: sendRateLimited, retry: time.Second}, 429},
		{sendResult{batchID: 7, created: 2}, 201}, {sendResult{skipped: 2}, 200},
		{sendResult{code: "brand_new_code"}, 500},
	} {
		if got := sendStatus(c.res); got != c.want {
			t.Errorf("sendStatus(%+v) = %d, want %d", c.res, got, c.want)
		}
	}
	if st := sendStatus(sendResult{code: "x"}); st >= 200 && st < 300 {
		t.Errorf("unknown code answered %d", st)
	}
	if got := sendStatus(sendResult{code: sendRateLimited}); got != http.StatusTooManyRequests {
		t.Errorf("rate_limited = %d", got)
	}
}

func TestSendLimiter(t *testing.T) {
	hn := newHarness(t)
	now := time.Unix(1_800_000_000, 0)
	hn.srv.Now = func() time.Time { return now }
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	for i := 0; i < sendCopiesLimit; i++ {
		if res := hn.send(a, sendBody(bob, false, d.ID)); res.code == sendRateLimited { // later ones meet the pair cap
			t.Fatalf("send %d rate limited", i+1)
		}
	}
	res := hn.wantSend(a, sendBody(bob, false, d.ID), sendRateLimited)
	if res.retry <= 0 {
		t.Fatalf("retry %v", res.retry)
	}
	now = now.Add(sendCopiesWindow + time.Second)
	if res := hn.send(a, sendBody(bob, false, d.ID)); res.code == sendRateLimited {
		t.Fatal("still limited after the window")
	}
}

func TestSendSnapshotSurvivesEditAndDelete(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	hn.setKind(d.ID, kindAnniversaryID)
	res := hn.wantSend(a, sendBody(bob, false, d.ID), "")
	if res.batchID == 0 || res.created != 1 || res.skipped != 0 || sendStatus(res) != 201 {
		t.Fatalf("result %+v", res)
	}
	want := fSendItem{ID: 1, BatchID: res.batchID, SourceBirthdayID: d.ID, Name: "Sam Rivera", Month: 11, Day: 21, Year: 1990, Yearly: true, KindName: "Anniversary"}
	if len(hn.store.sendItems) != 1 || hn.store.sendItems[0] != want {
		t.Fatalf("items %+v, want %+v", hn.store.sendItems, want)
	}
	hn.wantStatus(hn.putDate(alice, d.ID, `{"name":"Renamed","month":3,"day":4,"year":2000}`), 200, "")
	if hn.store.sendItems[0] != want {
		t.Fatalf("item changed by edit: %+v", hn.store.sendItems[0])
	}
	if rec := hn.as(alice, "DELETE", fmt.Sprintf("/api/birthdays/%d", d.ID), ""); rec.Code >= 300 {
		t.Fatalf("delete %d", rec.Code)
	}
	want.SourceBirthdayID = 0
	if hn.store.sendItems[0] != want {
		t.Fatalf("item after delete %+v, want %+v", hn.store.sendItems[0], want)
	}
}

func TestSendLinkFalseAssignsNoGroup(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d1, d2 := hn.create(alice, sam), hn.create(alice, sam)
	res := hn.wantSend(a, sendBody(bob, false, d1.ID, d2.ID), "")
	if res.created != 2 || res.skipped != 0 || len(hn.store.linkGroups) != 0 || hn.groupOf(d1.ID) != 0 || hn.groupOf(d2.ID) != 0 {
		t.Fatalf("result %+v groups %v", res, hn.store.linkGroups)
	}
}

func TestSendLinkTrueGroupsReusesAndSkips(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	fresh, existing, held := hn.create(alice, sam), hn.create(alice, sam), hn.create(alice, sam)
	theirs := hn.create(bob, sam)
	hn.store.linkGroups = []int64{1, 2}
	set := func(id, g int64) {
		for i := range hn.store.birthdays {
			if hn.store.birthdays[i].ID == id {
				hn.store.birthdays[i].LinkGroupID = g
			}
		}
	}
	set(existing.ID, 1)
	set(held.ID, 2)
	set(theirs.ID, 2) // bob already holds a date in group 2
	res := hn.wantSend(a, sendBody(bob, true, fresh.ID, existing.ID, held.ID), "")
	if res.created != 2 || res.skipped != 1 {
		t.Fatalf("result %+v", res)
	}
	if g := hn.groupOf(fresh.ID); g != 3 || len(hn.store.linkGroups) != 3 {
		t.Fatalf("fresh group %d, groups %v", g, hn.store.linkGroups)
	}
	if hn.groupOf(existing.ID) != 1 || hn.groupOf(held.ID) != 2 {
		t.Fatal("existing groups changed")
	}
	got := map[int64]int64{}
	for _, it := range hn.store.sendItems {
		got[it.SourceBirthdayID] = it.LinkGroupID
	}
	if len(got) != 2 || got[fresh.ID] != 3 || got[existing.ID] != 1 {
		t.Fatalf("items %v", got)
	}
}

func TestSendAllSkippedWritesNothingAndIgnoresCaps(t *testing.T) {
	hn := newHarness(t)
	hn.stepClock()
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	hn.create(bob, sam)
	hn.store.linkGroups = []int64{1}
	for i := range hn.store.birthdays {
		hn.store.birthdays[i].LinkGroupID = 1
	}
	for i := 0; i < maxPendingPerPair; i++ { // the pair is at its cap
		hn.store.sendBatches = append(hn.store.sendBatches, fSendBatch{ID: int64(i + 1), SenderID: a.user.ID, RecipientID: hn.store.users[bob].ID})
	}
	res := hn.wantSend(a, sendBody(bob, true, d.ID), "")
	if res.batchID != 0 || res.created != 0 || res.skipped != 1 || sendStatus(res) != 200 {
		t.Fatalf("result %+v", res)
	}
	if len(hn.store.sendBatches) != maxPendingPerPair || len(hn.store.sendItems) != 0 || len(hn.store.linkGroups) != 1 {
		t.Fatal("an all-skipped send wrote state")
	}
}

func TestSendCaps(t *testing.T) {
	hn := newHarness(t)
	hn.stepClock()
	a := hn.viewerOf(alice)
	d := hn.create(alice, sam)
	recips := []string{bob, carol, dan, "erin@example.test"}
	for _, r := range recips {
		hn.viewerOf(r)
	}
	hn.viewerOf("frank@example.test")
	for _, r := range recips {
		for i := 0; i < maxPendingPerPair; i++ {
			hn.wantSend(a, sendBody(r, true, d.ID), "")
		}
	}
	batches, items, groups := len(hn.store.sendBatches), len(hn.store.sendItems), len(hn.store.linkGroups)
	if batches != 20 {
		t.Fatalf("%d batches", batches)
	}
	// Both caps hit for bob: the pair cap wins.
	hn.wantSend(a, sendBody(bob, true, d.ID), sendPendingPair)
	hn.wantSend(a, sendBody("frank@example.test", true, d.ID), sendPendingTotal)
	e := hn.create(alice, sam) // an ungrouped date: a refused send must not leave a new group
	hn.wantSend(a, sendBody("frank@example.test", true, e.ID), sendPendingTotal)
	if len(hn.store.sendBatches) != batches || len(hn.store.sendItems) != items || len(hn.store.linkGroups) != groups || hn.groupOf(e.ID) != 0 {
		t.Fatal("a refused send left state")
	}
}

func TestSendCapsSixthToOneRecipient(t *testing.T) {
	hn := newHarness(t)
	hn.stepClock()
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	for i := 0; i < maxPendingPerPair; i++ {
		hn.wantSend(a, sendBody(bob, false, d.ID), "")
	}
	hn.wantSend(a, sendBody(bob, false, d.ID), sendPendingPair)
	if len(hn.store.sendBatches) != 5 || len(hn.store.sendItems) != 5 {
		t.Fatal("refused send left state")
	}
}

func TestSendLockOrder(t *testing.T) {
	for _, senderLower := range []bool{true, false} {
		t.Run(fmt.Sprintf("senderLower=%t", senderLower), func(t *testing.T) {
			hn := newHarness(t)
			var a, b viewer
			if senderLower {
				a = hn.viewerOf(alice)
				b = hn.viewerOf(bob)
			} else {
				b = hn.viewerOf(bob)
				a = hn.viewerOf(alice)
			}
			d1, d2 := hn.create(alice, sam), hn.create(alice, sam)
			log := []string{}
			hn.store.lockLog = &log
			hn.wantSend(a, sendBody(bob, true, d2.ID, d1.ID), "")
			lo, hi := min(a.user.ID, b.user.ID), max(a.user.ID, b.user.ID)
			want := []string{fmt.Sprintf("lock-user-nokey:%d", lo), fmt.Sprintf("lock-user-nokey:%d", hi),
				fmt.Sprintf("lock-owned:%d", d1.ID), fmt.Sprintf("lock-owned:%d", d2.ID)}
			if strings.Join(log, ",") != strings.Join(want, ",") {
				t.Fatalf("lock log %v, want %v", log, want)
			}
		})
	}
}

func TestSendItemsFailureRollsBackBatchAndGroups(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	hn.store.failInsertSendItems = errors.New("boom")
	if _, err := hn.srv.sendCopies(context.Background(), a, []byte(sendBody(bob, true, d.ID))); err == nil {
		t.Fatal("want an error")
	}
	hn.nothingSent()
}

func TestSendBatchInsertFailureLeavesNothing(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	hn.store.failInsertSendBatch = errors.New("boom")
	if _, err := hn.srv.sendCopies(context.Background(), a, []byte(sendBody(bob, true, d.ID))); err == nil {
		t.Fatal("want an error")
	}
	hn.nothingSent()
}

func TestSendUnderLockRecheckRefuses(t *testing.T) {
	cases := []struct {
		name string
		hook func(hn *harness, d, other int64) *lockHook
		want []string
	}{
		{"deleted after the pre-check", func(hn *harness, d, _ int64) *lockHook {
			return &lockHook{fn: func(tx *fakeStore, _ int64) {
				tx.birthdays = slices.DeleteFunc(tx.birthdays, func(b fBirthday) bool { return b.ID == d })
			}}
		}, []string{sendNotFound}},
		{"owner changed", func(hn *harness, d, _ int64) *lockHook {
			return &lockHook{fn: func(tx *fakeStore, _ int64) {
				for i := range tx.birthdays {
					if tx.birthdays[i].ID == d {
						tx.birthdays[i].OwnerID = tx.users[bob].ID
					}
				}
			}}
		}, []string{sendNotFound}},
		{"stays visible as a shared date", func(hn *harness, d, _ int64) *lockHook {
			return &lockHook{fn: func(tx *fakeStore, _ int64) {
				for i := range tx.birthdays {
					if tx.birthdays[i].ID == d {
						tx.birthdays[i].OwnerID = tx.users[bob].ID
					}
				}
				tx.shares = append(tx.shares, fShare{BirthdayID: d, Email: alice})
			}}
		}, []string{sendNotFound, sendNotOwned}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			hn := newHarness(t)
			a := hn.viewerOf(alice)
			hn.viewerOf(bob)
			d, other := hn.create(alice, sam), hn.create(alice, sam)
			hn.store.onLockOwned = c.hook(hn, d.ID, other.ID)
			res := hn.send(a, sendBody(bob, true, d.ID, other.ID))
			if !slices.Contains(c.want, res.code) {
				t.Fatalf("code %q, want one of %v", res.code, c.want)
			}
			hn.nothingSent()
		})
	}
}

func TestSendShortRowsRollBack(t *testing.T) {
	for _, name := range []string{"link group", "items"} {
		t.Run(name, func(t *testing.T) {
			hn := newHarness(t)
			a := hn.viewerOf(alice)
			hn.viewerOf(bob)
			d := hn.create(alice, sam)
			if name == "link group" {
				hn.store.failLinkGroupShort = true
			} else {
				hn.store.failSendItemsShort = true
			}
			hn.wantSend(a, sendBody(bob, true, d.ID), sendNotFound)
			hn.nothingSent()
		})
	}
}

func TestSendRecipientDeletedBetweenLookupAndLock(t *testing.T) {
	hn := newHarness(t)
	b := hn.viewerOf(bob)
	a := hn.viewerOf(alice)
	d := hn.create(alice, sam)
	hn.store.onLockUserNoKey = &userHook{id: b.user.ID, fn: func(tx *fakeStore) { delete(tx.users, bob) }}
	hn.wantSend(a, sendBody(bob, true, d.ID), sendUnknownRecipient)
	hn.nothingSent()
}

func TestSendSenderDeletedBeforeLock(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	hn.store.onLockUserNoKey = &userHook{id: a.user.ID, fn: func(tx *fakeStore) { delete(tx.users, alice) }}
	hn.wantSend(a, sendBody(bob, true, d.ID), sendNotFound)
	hn.nothingSent()
}

func TestSendRecipientIDEqualToSenderIsSelfSendWithoutLocks(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	log := []string{}
	hn.store.lockLog = &log
	hn.store.forceRecipientID = a.user.ID
	hn.wantSend(a, sendBody(bob, true, d.ID), sendSelf)
	if len(log) != 0 {
		t.Fatalf("locks taken: %v", log)
	}
	hn.nothingSent()
}

func TestSendSkipsDateWhenRecipientJoinsGroupUnderLock(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	b := hn.viewerOf(bob)
	d := hn.create(alice, sam)
	hn.store.linkGroups = []int64{1}
	hn.store.birthdays[0].LinkGroupID = 1
	hn.store.onLockUserNoKey = &userHook{id: b.user.ID, fn: func(tx *fakeStore) { // a concurrent accept got there first
		tx.nextID++
		tx.birthdays = append(tx.birthdays, fBirthday{ID: tx.nextID, OwnerID: b.user.ID, Name: "Copy", Month: 11, Day: 21, LinkGroupID: 1})
	}}
	res := hn.wantSend(a, sendBody(bob, true, d.ID), "")
	if res.created != 0 || res.skipped != 1 || res.batchID != 0 || len(hn.store.sendBatches) != 0 {
		t.Fatalf("result %+v", res)
	}
}

// The fake serializes InTx on its mutex, so this guards the copy-back only; the real proof is test_image.sh.
func TestSendAndRecipientWriteBothLand(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	var wg sync.WaitGroup
	var sendErr error
	var res sendResult
	status := 0
	wg.Add(2)
	go func() {
		defer wg.Done()
		res, sendErr = hn.srv.sendCopies(context.Background(), a, []byte(sendBody(bob, true, d.ID)))
	}()
	go func() {
		defer wg.Done()
		status = hn.as(bob, "POST", "/api/birthdays", sam).Code
	}()
	wg.Wait()
	if sendErr != nil || res.code != "" || status != 201 {
		t.Fatalf("send %+v %v, create %d", res, sendErr, status)
	}
	if len(hn.store.sendBatches) != 1 || len(hn.store.birthdays) != 2 {
		t.Fatalf("%d batches, %d dates", len(hn.store.sendBatches), len(hn.store.birthdays))
	}
}

// Regression guard that the caps are read inside the transaction (the fake serializes InTx; the real race is test_image.sh).
func TestSendCapSerialization(t *testing.T) {
	hn := newHarness(t)
	hn.stepClock()
	a := hn.viewerOf(alice)
	b := hn.viewerOf(bob)
	d := hn.create(alice, sam)
	for i := 0; i < maxPendingPerPair-1; i++ {
		hn.store.sendBatches = append(hn.store.sendBatches, fSendBatch{ID: int64(i + 1), SenderID: a.user.ID, RecipientID: b.user.ID})
	}
	results := make([]sendResult, 2)
	var wg sync.WaitGroup
	for i := range results {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], _ = hn.srv.sendCopies(context.Background(), a, []byte(sendBody(bob, false, d.ID)))
		}()
	}
	wg.Wait()
	ok, refused := 0, 0
	for _, r := range results {
		switch r.code {
		case "":
			ok++
		case sendPendingPair:
			refused++
		}
	}
	if ok != 1 || refused != 1 || len(hn.store.sendBatches) != maxPendingPerPair {
		t.Fatalf("results %+v, %d batches", results, len(hn.store.sendBatches))
	}
}
