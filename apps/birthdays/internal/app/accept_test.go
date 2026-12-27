package app

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

const acceptPath = "/api/birthdays/incoming/"

func itemsBody(ids ...int64) string { return `{"item_ids":` + idsJSON(ids...) + `}` }

func (hn *harness) accept(as, batch, body string) *httptest.ResponseRecorder {
	hn.t.Helper()
	return hn.as(as, "POST", acceptPath+batch+"/accept", body)
}

func (hn *harness) wantAccepted(rec *httptest.ResponseRecorder, created, unlinked int) {
	hn.t.Helper()
	want := fmt.Sprintf(`{"created":%d,"unlinked":%d}`, created, unlinked)
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != want {
		hn.t.Fatalf("accept = %d %q, want 200 %s", rec.Code, rec.Body.String(), want)
	}
}

// mkDates creates n dates for owner (names P0..), returning their ids.
func (hn *harness) mkDates(owner string, n int) []int64 {
	hn.t.Helper()
	var ids []int64
	for i := range n {
		ids = append(ids, hn.create(owner, fmt.Sprintf(`{"name":"P%d","month":3,"day":9,"year":1990}`, i)).ID)
	}
	return ids
}

// pending sends n new dates from `from` to `to` (both must be viewers already) and returns the batch's item ids.
func (hn *harness) pending(from, to string, link bool, n int) []int64 {
	hn.t.Helper()
	before := len(hn.store.sendItems)
	ids := hn.mkDates(from, n)
	hn.wantSend(hn.viewerOf(from), sendBody(to, link, ids...), "")
	var out []int64
	for _, it := range hn.store.sendItems[before:] {
		out = append(out, it.ID)
	}
	return out
}

func (hn *harness) ownedBy(email string) []fBirthday {
	id := hn.uid(email)
	var out []fBirthday
	for _, b := range hn.store.birthdays {
		if b.OwnerID == id {
			out = append(out, b)
		}
	}
	return out
}

func (hn *harness) remindersOf(email string) []fReminder {
	id := hn.uid(email)
	var out []fReminder
	for _, r := range hn.store.reminders {
		if r.UserID == id {
			out = append(out, r)
		}
	}
	return out
}

func (hn *harness) setUser(email string, fn func(u *db.User)) {
	hn.t.Helper()
	hn.viewerOf(email)
	u := hn.store.users[email]
	fn(&u)
	hn.store.users[email] = u
}

// seedOwned gives owner n extra dates straight in the store.
func (hn *harness) seedOwned(email string, n int) {
	id := hn.uid(email)
	for range n {
		hn.store.nextID++
		hn.store.birthdays = append(hn.store.birthdays, fBirthday{ID: hn.store.nextID, OwnerID: id, Name: "Seed", Month: 1, Day: 1})
	}
}

// state is a short string of every row count an accept could change.
func (hn *harness) state() string {
	return fmt.Sprintf("batches=%d items=%d dates=%d reminders=%d", len(hn.store.sendBatches), len(hn.store.sendItems),
		len(hn.store.birthdays), len(hn.store.reminders))
}

func threeUsers(t *testing.T) *harness {
	hn := newHarness(t)
	hn.stepClock()
	hn.viewerOf(alice)
	hn.viewerOf(bob)
	hn.viewerOf(carol)
	return hn
}

func TestAcceptExactBodyAndClosesBatch(t *testing.T) {
	hn := threeUsers(t)
	items := hn.pending(alice, bob, false, 3)
	hn.wantAccepted(hn.accept(bob, "1", itemsBody(items[0], items[2])), 2, 0)
	got := hn.ownedBy(bob)
	if len(got) != 2 || got[0].Name != "P0" || got[1].Name != "P2" {
		t.Fatalf("copies = %+v", got)
	}
	if len(hn.store.sendBatches) != 0 || len(hn.store.sendItems) != 0 {
		t.Fatalf("batch kept after accept (unticked items must go with it): %s", hn.state())
	}
	if len(hn.ownedBy(alice)) != 3 {
		t.Fatalf("the sender's dates changed")
	}
}

func TestAcceptBodyShapeIs400BeforeAnyRead(t *testing.T) {
	hn := threeUsers(t)
	hn.pending(alice, bob, false, 1)
	var log []string
	hn.store.lockLog = &log
	for _, body := range []string{``, `{`, `{}`, `null`, `[]`, `{"item_ids":null}`, `{"item_ids":[]}`, `{"item_ids":"1"}`,
		`{"item_ids":["1"]}`, `{"item_ids":[1.5]}`, `{"item_ids":[null]}`, `{"item_ids":{}}`} {
		for _, batch := range []string{"1", "99"} { // a missing batch is still a body error: the shape is decided first
			hn.wantStatus(hn.accept(bob, batch, body), 400, "empty")
		}
	}
	if len(log) != 0 {
		t.Fatalf("a body error reached the store: %v", log)
	}
	if hn.state() != "batches=1 items=1 dates=1 reminders=0" {
		t.Fatalf("state changed: %s", hn.state())
	}
}

func TestAcceptNotThisViewersPendingBatchIs404AndKeepsIt(t *testing.T) {
	hn := threeUsers(t)
	b1 := hn.pending(alice, bob, false, 1)   // batch 1: bob's
	b2 := hn.pending(alice, carol, false, 1) // batch 2: carol's
	b3 := hn.pending(alice, bob, false, 1)   // batch 3: bob's, cancelled below
	hn.wantStatus(hn.as(alice, "DELETE", "/api/birthdays/sent/3", ""), 204, "")
	before := hn.state()
	for _, tc := range []struct{ as, batch, body string }{
		{carol, "1", itemsBody(b1[0])},    // another recipient's batch
		{alice, "1", itemsBody(b1[0])},    // the sender's own
		{bob, "2", itemsBody(b2[0])},      // carol's batch
		{bob, "3", itemsBody(b3[0])},      // cancelled
		{bob, "99", itemsBody(1)},         // missing
		{bob, "1", itemsBody(b2[0])},      // a foreign item id (another batch's item)
		{bob, "1", itemsBody(b1[0], 999)}, // one foreign id spoils the lot
		{bob, "1", itemsBody(0)},
		{bob, "1", itemsBody(-1)},
	} {
		hn.wantStatus(hn.accept(tc.as, tc.batch, tc.body), 404, "batch_not_found")
	}
	for _, id := range []string{"1x", "+1", "abc", "0", "-1", "03", "99999999999999999999"} {
		hn.wantStatus(hn.accept(bob, id, itemsBody(b1[0])), 404, "batch_not_found")
	}
	if hn.state() != before {
		t.Fatalf("a refused accept changed state: %s -> %s", before, hn.state())
	}
	hn.wantAccepted(hn.accept(bob, "1", itemsBody(b1[0])), 1, 0)
	hn.wantStatus(hn.accept(bob, "1", itemsBody(b1[0])), 404, "batch_not_found") // answered
}

func TestAccept501DistinctIDsIs404WithNoStoreCall(t *testing.T) {
	hn := threeUsers(t)
	hn.pending(alice, bob, false, 1)
	var log []string
	hn.store.lockLog = &log
	ids := make([]int64, maxBulkIDs+1)
	for i := range ids {
		ids[i] = int64(i + 1)
	}
	hn.wantStatus(hn.accept(bob, "1", itemsBody(ids...)), 404, "batch_not_found")
	if len(log) != 0 {
		t.Fatalf("store reached: %v", log)
	}
}

func TestAcceptBodyCapIs16KiBNot4(t *testing.T) {
	hn := threeUsers(t)
	hn.pending(alice, bob, false, 1)
	ids := make([]int64, maxBulkIDs)
	for i := range ids {
		ids[i] = 10000000 + int64(i)
	}
	body := itemsBody(ids...)
	if len(body) <= 4096 || len(body) >= 16384 {
		t.Fatalf("body is %d bytes, the contrast needs 4096 < len < 16384", len(body))
	}
	hn.wantStatus(hn.accept(bob, "1", body), 404, "batch_not_found")
	hn.wantStatus(hn.as(bob, "POST", acceptPath+"1/decline", body), 413, "too_large")
}

func TestAcceptRepeatedIDYieldsOneCopy(t *testing.T) {
	hn := threeUsers(t)
	items := hn.pending(alice, bob, false, 2)
	hn.wantAccepted(hn.accept(bob, "1", itemsBody(items[0], items[0], items[0])), 1, 0)
	if len(hn.ownedBy(bob)) != 1 {
		t.Fatalf("copies = %d", len(hn.ownedBy(bob)))
	}
}

func TestAcceptCapAndCountUseTheDeduplicatedIDs(t *testing.T) {
	hn := threeUsers(t)
	items := hn.pending(alice, bob, false, 2)
	hn.seedOwned(bob, 499)
	hn.wantAccepted(hn.accept(bob, "1", itemsBody(items[0], items[0], items[0])), 1, 0) // raw length 3 would be 409
	if len(hn.ownedBy(bob)) != 500 {
		t.Fatalf("owned = %d", len(hn.ownedBy(bob)))
	}

	hn2 := threeUsers(t)
	hn2.pending(alice, bob, false, 1)
	var dup []int64
	for i := range 251 { // 502 ids, 251 distinct: not the id-count refusal, the item lookup says 404
		dup = append(dup, int64(i+1), int64(i+1))
	}
	var log []string
	hn2.store.lockLog = &log
	hn2.wantStatus(hn2.accept(bob, "1", itemsBody(dup...)), 404, "batch_not_found")
	if len(log) == 0 || log[0] != "lock-batch:1" {
		t.Fatalf("locks = %v, want the request to reach the batch lock", log)
	}
}

func TestAcceptCap(t *testing.T) {
	cases := []struct {
		owned  int
		ticked int
		room   int
	}{{499, 2, 1}, {500, 1, 0}, {500, 2, 0}}
	for _, tc := range cases {
		t.Run(fmt.Sprintf("owned%d_take%d", tc.owned, tc.ticked), func(t *testing.T) {
			hn := threeUsers(t)
			items := hn.pending(alice, bob, false, 2)
			hn.seedOwned(bob, tc.owned)
			before := hn.state()
			rec := hn.accept(bob, "1", itemsBody(items[:tc.ticked]...))
			want := fmt.Sprintf(`{"error":"too_many_birthdays","room":%d}`, tc.room)
			if rec.Code != 409 || strings.TrimSpace(rec.Body.String()) != want {
				t.Fatalf("accept = %d %q, want 409 %s", rec.Code, rec.Body.String(), want)
			}
			if hn.state() != before {
				t.Fatalf("refused accept changed state: %s -> %s", before, hn.state())
			}
		})
	}
	t.Run("exactly500", func(t *testing.T) {
		hn := threeUsers(t)
		items := hn.pending(alice, bob, false, 2)
		hn.seedOwned(bob, 498)
		hn.wantAccepted(hn.accept(bob, "1", itemsBody(items...)), 2, 0)
		if len(hn.ownedBy(bob)) != 500 {
			t.Fatalf("owned = %d", len(hn.ownedBy(bob)))
		}
	})
}

func TestAcceptDuplicatesAreAddedAnyway(t *testing.T) {
	hn := threeUsers(t)
	hn.create(bob, `{"name":"P0","month":3,"day":9,"year":1990}`)
	items := hn.pending(alice, bob, false, 1)
	hn.wantAccepted(hn.accept(bob, "1", itemsBody(items...)), 1, 0)
	if len(hn.ownedBy(bob)) != 2 {
		t.Fatalf("owned = %d, want the duplicate added", len(hn.ownedBy(bob)))
	}
}

func TestAcceptRemindersFollowAutoRemind(t *testing.T) {
	hn := threeUsers(t)
	hn.setUser(bob, func(u *db.User) { u.AutoRemind = true; u.DefaultOffsets = []int16{3, 1} })
	items := hn.pending(alice, bob, false, 2)
	hn.wantAccepted(hn.accept(bob, "1", itemsBody(items...)), 2, 0)
	rems := hn.remindersOf(bob)
	if len(rems) != 2 {
		t.Fatalf("reminders = %+v", rems)
	}
	for _, r := range rems {
		if !slices.Equal(r.Offsets, []int16{3, 1}) {
			t.Errorf("offsets = %v", r.Offsets)
		}
	}
	hn.setUser(carol, func(u *db.User) { u.AutoRemind = false; u.DefaultOffsets = []int16{3, 1} })
	items = hn.pending(alice, carol, false, 2)
	hn.wantAccepted(hn.accept(carol, "1", itemsBody(items...)), 2, 0)
	if len(hn.remindersOf(carol)) != 0 {
		t.Fatalf("reminders with auto_remind off: %+v", hn.remindersOf(carol))
	}
}

func TestAcceptKindMapping(t *testing.T) {
	hn := threeUsers(t)
	hn.store.kinds = append(hn.store.kinds,
		fKind{ID: 4, UserID: hn.uid(bob), Name: "Pets"}, fKind{ID: 5, UserID: hn.uid(alice), Name: "Secret"})
	items := hn.pending(alice, bob, false, 4)
	for i, name := range []string{"BIRTHDAY", "anniversary", "pets", "Secret"} {
		hn.store.sendItems[i].KindName = name
	}
	hn.wantAccepted(hn.accept(bob, "1", itemsBody(items...)), 4, 0)
	var got []int64
	for _, b := range hn.ownedBy(bob) {
		got = append(got, b.KindID)
	}
	if !slices.Equal(got, []int64{1, 2, 4, 3}) {
		t.Fatalf("kinds = %v, want [1 2 4 3]", got)
	}
}

// groupTogether puts the given dates in one fresh link group and returns its id.
func (hn *harness) groupTogether(ids ...int64) int64 {
	g := int64(len(hn.store.linkGroups) + 1)
	hn.store.linkGroups = append(hn.store.linkGroups, g)
	for i := range hn.store.birthdays {
		if slices.Contains(ids, hn.store.birthdays[i].ID) {
			hn.store.birthdays[i].LinkGroupID = g
		}
	}
	return g
}

func (hn *harness) deleteDates(ids ...int64) {
	hn.store.birthdays = slices.DeleteFunc(hn.store.birthdays, func(b fBirthday) bool { return slices.Contains(ids, b.ID) })
	for i := range hn.store.sendItems { // ON DELETE SET NULL on the snapshot's source
		if slices.Contains(ids, hn.store.sendItems[i].SourceBirthdayID) {
			hn.store.sendItems[i].SourceBirthdayID = 0
		}
	}
}

func TestAcceptLinkedSenderStillInGroupJoinsIt(t *testing.T) {
	hn := threeUsers(t)
	dates := hn.mkDates(alice, 2)
	g := hn.groupTogether(dates...)
	hn.wantSend(hn.viewerOf(alice), sendBody(bob, true, dates...), "")
	hn.wantAccepted(hn.accept(bob, "1", itemsBody(1, 2)), 2, 0)
	for _, b := range hn.ownedBy(bob) {
		if b.LinkGroupID != g {
			t.Errorf("copy %d group %d, want %d", b.ID, b.LinkGroupID, g)
		}
	}
}

func TestAcceptLinkedDeletedOriginal(t *testing.T) {
	t.Run("sender holds another copy in the group", func(t *testing.T) {
		hn := threeUsers(t)
		dates := hn.mkDates(alice, 2)
		g := hn.groupTogether(dates...)
		hn.wantSend(hn.viewerOf(alice), sendBody(bob, true, dates[0]), "")
		hn.deleteDates(dates[0])
		hn.store.sendItems[0].SourceBirthdayID = 0
		hn.wantAccepted(hn.accept(bob, "1", itemsBody(1)), 1, 0)
		if got := hn.ownedBy(bob)[0].LinkGroupID; got != g {
			t.Fatalf("group = %d, want %d", got, g)
		}
	})
	t.Run("sender holds none", func(t *testing.T) {
		hn := threeUsers(t)
		dates := hn.mkDates(alice, 1)
		hn.groupTogether(dates...)
		hn.wantSend(hn.viewerOf(alice), sendBody(bob, true, dates...), "")
		hn.deleteDates(dates...)
		hn.store.sendItems[0].SourceBirthdayID = 0
		hn.wantAccepted(hn.accept(bob, "1", itemsBody(1)), 1, 1)
		if got := hn.ownedBy(bob)[0].LinkGroupID; got != 0 {
			t.Fatalf("group = %d, want none", got)
		}
	})
}

func TestAcceptLinkedSenderLeftAndMixed(t *testing.T) {
	hn := threeUsers(t)
	dates := hn.mkDates(alice, 3)
	g1 := hn.groupTogether(dates[0], dates[1])
	hn.groupTogether(dates[2])
	hn.wantSend(hn.viewerOf(alice), sendBody(bob, true, dates...), "")
	hn.deleteDates(dates[2]) // the sender left group 2
	hn.wantAccepted(hn.accept(bob, "1", itemsBody(1, 2, 3)), 3, 1)
	got := hn.ownedBy(bob)
	if got[0].LinkGroupID != g1 || got[1].LinkGroupID != g1 || got[2].LinkGroupID != 0 {
		t.Fatalf("groups = %d %d %d", got[0].LinkGroupID, got[1].LinkGroupID, got[2].LinkGroupID)
	}
	// every sender date gone: all copies unlinked and counted
	hn2 := threeUsers(t)
	d2 := hn2.mkDates(alice, 2)
	hn2.groupTogether(d2...)
	hn2.wantSend(hn2.viewerOf(alice), sendBody(bob, true, d2...), "")
	hn2.deleteDates(d2...)
	hn2.wantAccepted(hn2.accept(bob, "1", itemsBody(1, 2)), 2, 2)
}

func TestAcceptLinkedConcurrentLeaveLandsUnlinked(t *testing.T) {
	hn := threeUsers(t)
	dates := hn.mkDates(alice, 2)
	hn.groupTogether(dates...)
	hn.wantSend(hn.viewerOf(alice), sendBody(bob, true, dates...), "")
	hn.store.onLockUserNoKey = &userHook{id: hn.uid(alice), fn: func(tx *fakeStore) {
		tx.birthdays = slices.DeleteFunc(tx.birthdays, func(b fBirthday) bool { return b.OwnerID == hn.uid(alice) })
	}}
	hn.wantAccepted(hn.accept(bob, "1", itemsBody(1, 2)), 2, 2)
	if !hn.store.onLockUserNoKey.fired {
		t.Fatal("hook never ran")
	}
	for _, b := range hn.ownedBy(bob) {
		if b.LinkGroupID != 0 {
			t.Errorf("copy %d kept group %d", b.ID, b.LinkGroupID)
		}
	}
}

func TestAcceptUnlinkedBatchNeverTakesTheSenderLock(t *testing.T) {
	hn := threeUsers(t)
	hn.pending(alice, bob, false, 1)
	var log []string
	hn.store.lockLog = &log
	hn.wantAccepted(hn.accept(bob, "1", itemsBody(1)), 1, 0)
	want := []string{"lock-batch:1", fmt.Sprintf("lock-user-nokey:%d", hn.uid(bob))}
	if !slices.Equal(log, want) {
		t.Fatalf("locks = %v, want %v", log, want)
	}
}

func TestAcceptLockOrder(t *testing.T) {
	for _, tc := range []struct{ from, to string }{{alice, bob}, {bob, alice}} { // sender id lower, then higher
		hn := threeUsers(t)
		dates := hn.mkDates(tc.from, 1)
		hn.wantSend(hn.viewerOf(tc.from), sendBody(tc.to, true, dates...), "")
		var log []string
		hn.store.lockLog = &log
		hn.wantAccepted(hn.accept(tc.to, "1", itemsBody(1)), 1, 0)
		lo, hi := min(hn.uid(alice), hn.uid(bob)), max(hn.uid(alice), hn.uid(bob))
		want := []string{"lock-batch:1", fmt.Sprintf("lock-user-nokey:%d", lo), fmt.Sprintf("lock-user-nokey:%d", hi)}
		if !slices.Equal(log, want) {
			t.Fatalf("%s->%s locks = %v, want %v", tc.from, tc.to, log, want)
		}
	}
}

func TestAcceptRollbacks(t *testing.T) {
	setup := func(t *testing.T) (*harness, string) {
		hn := threeUsers(t)
		hn.setUser(bob, func(u *db.User) { u.AutoRemind = true })
		dates := hn.mkDates(alice, 2)
		hn.groupTogether(dates...)
		hn.wantSend(hn.viewerOf(alice), sendBody(bob, true, dates...), "")
		return hn, hn.state()
	}
	check := func(t *testing.T, hn *harness, before string) {
		t.Helper()
		hn.wantStatus(hn.accept(bob, "1", itemsBody(1, 2)), 404, "batch_not_found")
		if hn.state() != before {
			t.Fatalf("rollback left state: %s -> %s", before, hn.state())
		}
	}
	t.Run("short copy insert", func(t *testing.T) {
		hn, before := setup(t)
		hn.store.shortInsertCopies = true
		check(t, hn, before)
	})
	t.Run("short reminder insert", func(t *testing.T) {
		hn, before := setup(t)
		hn.store.shortCopyReminders = true
		check(t, hn, before)
	})
	t.Run("sender row gone at its lock", func(t *testing.T) {
		hn, before := setup(t)
		hn.store.onLockUserNoKey = &userHook{id: hn.uid(alice), fn: func(tx *fakeStore) { delete(tx.users, alice) }}
		check(t, hn, before)
		if !hn.store.onLockUserNoKey.fired {
			t.Fatal("hook never ran")
		}
	})
	t.Run("cancel wins at the batch lock", func(t *testing.T) {
		hn, _ := setup(t)
		hn.store.onLockBatch = &batchHook{fn: func(st *fakeStore) { st.removeBatch(1); hn.store.removeBatch(1) }}
		hn.wantStatus(hn.accept(bob, "1", itemsBody(1, 2)), 404, "batch_not_found")
		if !hn.store.onLockBatch.fired || len(hn.ownedBy(bob)) != 0 || len(hn.store.reminders) != 0 {
			t.Fatalf("cancel-wins left state: %s", hn.state())
		}
	})
	t.Run("store failure is 500", func(t *testing.T) {
		hn, before := setup(t)
		hn.store.failDeleteIncoming = errBoom
		hn.wantStatus(hn.accept(bob, "1", itemsBody(1, 2)), 500, "internal")
		if hn.state() != before {
			t.Fatalf("failure left state: %s", hn.state())
		}
	})
	for _, q := range []string{"LockIncomingBatch", "LockUserNoKey", "ListBatchItems", "CountOwnedBirthdays", "InsertBirthdayCopies", "InsertCopyReminders"} {
		t.Run("store failure in "+q+" is 500", func(t *testing.T) {
			hn, before := setup(t)
			hn.store.failAcceptQuery = q
			hn.wantStatus(hn.accept(bob, "1", itemsBody(1, 2)), 500, "internal")
			if hn.state() != before || len(hn.ownedBy(bob)) != 0 || len(hn.store.sendBatches) != 1 {
				t.Fatalf("failure left state: %s", hn.state())
			}
		})
	}
}

func TestAcceptRacesCancelAndItself(t *testing.T) {
	race := func(t *testing.T, first, second func(hn *harness) *httptest.ResponseRecorder) (*harness, [2]int) {
		hn := threeUsers(t)
		hn.pending(alice, bob, false, 1)
		var out [2]*httptest.ResponseRecorder
		var wg sync.WaitGroup
		wg.Add(2)
		go func() { defer wg.Done(); out[0] = first(hn) }()
		go func() { defer wg.Done(); out[1] = second(hn) }()
		wg.Wait()
		return hn, [2]int{out[0].Code, out[1].Code}
	}
	acceptCall := func(hn *harness) *httptest.ResponseRecorder { return hn.accept(bob, "1", itemsBody(1)) }
	cancelCall := func(hn *harness) *httptest.ResponseRecorder {
		return hn.as(alice, "DELETE", "/api/birthdays/sent/1", "")
	}

	hn, codes := race(t, acceptCall, cancelCall)
	switch codes {
	case [2]int{200, 404}: // accept won; cancelCall finds nothing
		if len(hn.ownedBy(bob)) != 1 {
			t.Fatalf("accept won but copies = %d", len(hn.ownedBy(bob)))
		}
	case [2]int{404, 204}: // cancelCall won
		if len(hn.ownedBy(bob)) != 0 {
			t.Fatalf("cancelCall won but copies = %d", len(hn.ownedBy(bob)))
		}
	default:
		t.Fatalf("accept vs cancelCall = %v", codes)
	}
	hn, codes = race(t, acceptCall, acceptCall)
	if !(codes == [2]int{200, 404} || codes == [2]int{404, 200}) || len(hn.ownedBy(bob)) != 1 {
		t.Fatalf("accept twice = %v, copies %d", codes, len(hn.ownedBy(bob)))
	}
}

// An unlisted code fails closed: 404 batch_not_found, never a 2xx.
func TestAcceptStatusUnknownCodeIsNotFound(t *testing.T) {
	status, code := acceptStatus("no_such_code")
	if status != http.StatusNotFound || code != acceptNotFound {
		t.Fatalf("acceptStatus(unknown) = %d %q, want 404 %q", status, code, acceptNotFound)
	}
}
