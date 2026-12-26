package app

import (
	"net/http/httptest"
	"slices"
	"strconv"
	"testing"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

func putJSON(hn *harness, path, body, email string) *httptest.ResponseRecorder {
	hn.t.Helper()
	return putItem(hn, path, body, email)
}

// seedOrder seeds items 1..n for testEmail with positions 0..n-1 (item k at position k-1).
func seedOrder(hn *harness, n int64) {
	for id := int64(1); id <= n; id++ {
		seedViewerItem(hn.store, id, "item", testEmail, id-1, false)
	}
}

// listIDs reads GET /api/items as the viewer and returns the ids in answer order.
func listIDs(hn *harness) []int64 {
	hn.t.Helper()
	rec := hn.do(req{method: "GET", path: "/api/items"})
	var got testItems
	decode(hn.t, rec.Body.String(), &got)
	var ids []int64
	for _, it := range got.Items {
		ids = append(ids, it.ID)
	}
	return ids
}

func idsOf(t *testing.T, body string) []int64 {
	t.Helper()
	var got testItems
	decode(t, body, &got)
	var ids []int64
	for _, it := range got.Items {
		ids = append(ids, it.ID)
	}
	return ids
}

func TestArchiveRestoreRoundTripIsPerPerson(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "a", testEmail, 0, false)
	hn.store.seedItemMember(db.ItemMember{ItemID: 1, Email: otherEmail, Position: 7})

	rec := putJSON(hn, "/api/items/1/archive", `{"archived":true}`, "")
	var got testItem
	decode(t, rec.Body.String(), &got)
	if rec.Code != 200 || !got.Archived || got.ID != 1 {
		t.Fatalf("archive = %d %q, want 200 archived", rec.Code, rec.Body.String())
	}
	var first db.ItemMember
	for _, m := range hn.store.itemMembers {
		switch m.Email {
		case testEmail:
			first = m
			if !m.ArchivedAt.Valid || m.Position != 0 {
				t.Fatalf("viewer row = %+v, want archived and position 0", m)
			}
		case otherEmail:
			if m.ArchivedAt.Valid || m.Position != 7 {
				t.Fatalf("other member row changed: %+v", m)
			}
		}
	}
	// Re-archiving is idempotent and keeps the first timestamp.
	if rec := putJSON(hn, "/api/items/1/archive", `{"archived":true}`, ""); rec.Code != 200 {
		t.Fatalf("re-archive = %d", rec.Code)
	}
	for _, m := range hn.store.itemMembers {
		if m.Email == testEmail && !m.ArchivedAt.Time.Equal(first.ArchivedAt.Time) {
			t.Fatalf("re-archive changed archived_at: %v -> %v", first.ArchivedAt.Time, m.ArchivedAt.Time)
		}
	}
	rec = putJSON(hn, "/api/items/1/archive", `{"archived":false}`, "")
	decode(t, rec.Body.String(), &got)
	if rec.Code != 200 || got.Archived {
		t.Fatalf("restore = %d %q, want 200 not archived", rec.Code, rec.Body.String())
	}
}

func TestArchiveNonMemberAndMissingAre404(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "theirs", otherEmail, 0, false)
	for name, path := range map[string]string{"non-member": "/api/items/1/archive", "missing": "/api/items/9/archive", "bad id": "/api/items/x/archive"} {
		wantBody(t, name, putJSON(hn, path, `{"archived":true}`, ""), 404, `{"error":"not_found"}`)
	}
	if hn.store.itemMembers[0].ArchivedAt.Valid {
		t.Fatal("a non-member archived another person's row")
	}
}

func TestArchiveInvalidBodies(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "a", testEmail, 0, false)
	for name, c := range map[string]struct{ body, want string }{
		"empty object": {`{}`, `{"error":"invalid","field":"archived"}`},
		"string":       {`{"archived":"yes"}`, `{"error":"invalid","field":"archived"}`},
		"null":         {`{"archived":null}`, `{"error":"invalid","field":"archived"}`},
		"unknown key":  {`{"archived":true,"x":1}`, `{"error":"invalid","field":"x"}`},
		"invalid utf8": {"{\"archived\":true,\"a\":\"\xff\"}", `{"error":"invalid"}`},
		"array":        {`[]`, `{"error":"invalid"}`},
	} {
		wantBody(t, name, putJSON(hn, "/api/items/1/archive", c.body, ""), 400, c.want)
	}
	if hn.store.itemMembers[0].ArchivedAt.Valid {
		t.Fatal("an invalid body archived the item")
	}
	// A non-member with an invalid body still gets 400, which reveals nothing.
	seedViewerItem(hn.store, 2, "theirs", otherEmail, 0, false)
	wantBody(t, "non-member", putJSON(hn, "/api/items/2/archive", `{}`, ""), 400, `{"error":"invalid","field":"archived"}`)
}

func TestArchiveFailureIs500(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "a", testEmail, 0, false)
	hn.store.failSetItemArchived = errBoom
	wantBody(t, "archive", putJSON(hn, "/api/items/1/archive", `{"archived":true}`, ""), 500, `{"error":"internal"}`)
}

func TestMovePositions(t *testing.T) {
	for name, c := range map[string]struct {
		id   int64
		body string
		want []int64
	}{
		"to the front":      {3, `{"before_id":1}`, []int64{3, 1, 2, 4}},
		"between two items": {1, `{"before_id":4}`, []int64{2, 3, 1, 4}},
		"to the end":        {1, `{"before_id":null}`, []int64{2, 3, 4, 1}},
		"already in place":  {2, `{"before_id":3}`, []int64{1, 2, 3, 4}},
		"last to end":       {4, `{"before_id":null}`, []int64{1, 2, 3, 4}},
	} {
		hn := newHarness(t)
		seedOrder(hn, 4)
		rec := putJSON(hn, "/api/items/"+strconv.FormatInt(c.id, 10)+"/position", c.body, "")
		if rec.Code != 200 {
			t.Errorf("%s: %d %q", name, rec.Code, rec.Body.String())
			continue
		}
		if got := idsOf(t, rec.Body.String()); !slices.Equal(got, c.want) {
			t.Errorf("%s: answer order %v, want %v", name, got, c.want)
		}
		if got := listIDs(hn); !slices.Equal(got, c.want) {
			t.Errorf("%s: GET order %v, want %v", name, got, c.want)
		}
		if rec.Body.String() != hn.do(req{method: "GET", path: "/api/items"}).Body.String() {
			t.Errorf("%s: the answer differs from a following GET /api/items", name)
		}
		for i, m := range orderedMembers(hn, testEmail) {
			if m.Position != int64(i) {
				t.Errorf("%s: positions not 0..n-1: %+v", name, orderedMembers(hn, testEmail))
				break
			}
		}
	}
}

func orderedMembers(hn *harness, email string) []db.ItemMember {
	var out []db.ItemMember
	for _, m := range hn.store.itemMembers {
		if m.Email == email {
			out = append(out, m)
		}
	}
	slices.SortFunc(out, func(a, b db.ItemMember) int { return int(a.Position - b.Position) })
	return out
}

func TestMoveOntoArchivedSlotKeepsArchivedItemInPlace(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "a", testEmail, 0, false)
	seedViewerItem(hn.store, 2, "b", testEmail, 1, true)
	seedViewerItem(hn.store, 3, "c", testEmail, 2, false)
	rec := putJSON(hn, "/api/items/3/position", `{"before_id":2}`, "")
	if got := idsOf(t, rec.Body.String()); rec.Code != 200 || !slices.Equal(got, []int64{1, 3, 2}) {
		t.Fatalf("move before an archived item = %d %v, want [1 3 2]", rec.Code, got)
	}
	var got testItems
	decode(t, rec.Body.String(), &got)
	if !got.Items[2].Archived {
		t.Fatalf("the archived item lost its flag: %+v", got.Items)
	}
}

func TestMoveOnlyChangesTheViewersOrder(t *testing.T) {
	hn := newHarness(t)
	seedOrder(hn, 3)
	for id := int64(1); id <= 3; id++ {
		hn.store.seedItemMember(db.ItemMember{ItemID: id, Email: otherEmail, Position: 10 + id})
	}
	if rec := putJSON(hn, "/api/items/1/position", `{"before_id":null}`, ""); rec.Code != 200 {
		t.Fatalf("move = %d", rec.Code)
	}
	for _, m := range orderedMembers(hn, otherEmail) {
		if m.Position != 10+m.ItemID {
			t.Fatalf("the other member's position changed: %+v", m)
		}
	}
}

func TestMoveInvalidBodiesLeaveOrderUnchanged(t *testing.T) {
	hn := newHarness(t)
	seedOrder(hn, 3)
	want := []int64{1, 2, 3}
	for name, c := range map[string]struct{ body, want string }{
		"equal to id":     {`{"before_id":2}`, `{"error":"invalid","field":"before_id"}`},
		"zero":            {`{"before_id":0}`, `{"error":"invalid","field":"before_id"}`},
		"negative":        {`{"before_id":-1}`, `{"error":"invalid","field":"before_id"}`},
		"fraction":        {`{"before_id":1.5}`, `{"error":"invalid","field":"before_id"}`},
		"string":          {`{"before_id":"a"}`, `{"error":"invalid","field":"before_id"}`},
		"missing key":     {`{}`, `{"error":"invalid","field":"before_id"}`},
		"unknown key":     {`{"before_id":1,"x":1}`, `{"error":"invalid","field":"x"}`},
		"only unknown":    {`{"x":1}`, `{"error":"invalid","field":"x"}`},
		"invalid utf8":    {"{\"before_id\":null,\"a\":\"\xff\"}", `{"error":"invalid"}`},
		"not an object":   {`null`, `{"error":"invalid"}`},
		"too big integer": {`{"before_id":99999999999999999999}`, `{"error":"invalid","field":"before_id"}`},
	} {
		wantBody(t, name, putJSON(hn, "/api/items/2/position", c.body, ""), 400, c.want)
		if got := listIDs(hn); !slices.Equal(got, want) {
			t.Errorf("%s changed the order: %v", name, got)
		}
	}
}

func TestMoveStaleBeforeIDIs409AndChangesNothing(t *testing.T) {
	hn := newHarness(t)
	seedOrder(hn, 3)
	seedViewerItem(hn.store, 9, "theirs", otherEmail, 0, false) // exists, but not the viewer's
	for name, body := range map[string]string{"gone": `{"before_id":42}`, "not the viewer's": `{"before_id":9}`} {
		wantBody(t, name, putJSON(hn, "/api/items/1/position", body, ""), 409, `{"error":"order_stale"}`)
	}
	if got := listIDs(hn); !slices.Equal(got, []int64{1, 2, 3}) {
		t.Fatalf("a stale move changed the order: %v", got)
	}
}

func TestMoveNonMemberIs404AndChangesNothing(t *testing.T) {
	hn := newHarness(t)
	seedOrder(hn, 2)
	seedViewerItem(hn.store, 9, "theirs", otherEmail, 5, false)
	wantBody(t, "non-member", putJSON(hn, "/api/items/9/position", `{"before_id":null}`, ""), 404, `{"error":"not_found"}`)
	wantBody(t, "missing", putJSON(hn, "/api/items/77/position", `{"before_id":1}`, ""), 404, `{"error":"not_found"}`)
	if got := listIDs(hn); !slices.Equal(got, []int64{1, 2}) {
		t.Fatalf("order changed: %v", got)
	}
	if m := orderedMembers(hn, otherEmail)[0]; m.Position != 5 {
		t.Fatalf("a non-member move touched the other row: %+v", m)
	}
	// A non-member with an invalid body gets 400, not 404.
	wantBody(t, "invalid", putJSON(hn, "/api/items/9/position", `{}`, ""), 400, `{"error":"invalid","field":"before_id"}`)
}

func TestMoveTakesLocksFirstAndNeverTheItemLock(t *testing.T) {
	hn := newHarness(t)
	seedOrder(hn, 3)
	if rec := putJSON(hn, "/api/items/1/position", `{"before_id":null}`, ""); rec.Code != 200 {
		t.Fatalf("move = %d", rec.Code)
	}
	if hn.store.lockPositionsCalls != 1 || hn.store.lockItemCalls != 0 {
		t.Fatalf("LockViewerPositions %d, LockItem %d; want 1 and 0", hn.store.lockPositionsCalls, hn.store.lockItemCalls)
	}
}

func TestMoveAndArchiveInvalidBodyMakeNoStoreCall(t *testing.T) {
	hn := newHarness(t)
	seedOrder(hn, 2)
	putJSON(hn, "/api/items/1/position", `{"before_id":1}`, "")
	putJSON(hn, "/api/items/1/archive", `{}`, "")
	if hn.store.storeCalls != 0 || hn.store.lockPositionsCalls != 0 {
		t.Fatalf("an invalid body reached the store: %d calls", hn.store.storeCalls)
	}
}

func TestMoveFailureRollsBack(t *testing.T) {
	hn := newHarness(t)
	seedOrder(hn, 3)
	hn.store.failSetViewerPositions = errBoom
	wantBody(t, "set", putJSON(hn, "/api/items/1/position", `{"before_id":null}`, ""), 500, `{"error":"internal"}`)
	hn.store.failSetViewerPositions = nil
	hn.store.failLockViewerPositions = errBoom
	wantBody(t, "lock", putJSON(hn, "/api/items/1/position", `{"before_id":null}`, ""), 500, `{"error":"internal"}`)
	hn.store.failLockViewerPositions = nil
	hn.store.failListViewerPositions = errBoom
	wantBody(t, "list", putJSON(hn, "/api/items/1/position", `{"before_id":null}`, ""), 500, `{"error":"internal"}`)
	hn.store.failListViewerPositions = nil
	if got := listIDs(hn); !slices.Equal(got, []int64{1, 2, 3}) {
		t.Fatalf("a failed move changed the order: %v", got)
	}
}

// TestMoveFailureAfterTheWriteRollsBack: SetViewerPositions succeeds and the re-read fails, so the transaction must
// undo the rewritten positions (the txStore undo).
func TestMoveFailureAfterTheWriteRollsBack(t *testing.T) {
	hn := newHarness(t)
	seedOrder(hn, 3)
	hn.store.failListViewerItems = errBoom
	wantBody(t, "move", putJSON(hn, "/api/items/1/position", `{"before_id":null}`, ""), 500, `{"error":"internal"}`)
	hn.store.failListViewerItems = nil
	if got := listIDs(hn); !slices.Equal(got, []int64{1, 2, 3}) {
		t.Fatalf("a move whose re-read failed left its write: %v", got)
	}
}

func TestArchiveFailureAfterTheWriteRollsBack(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "a", testEmail, 0, false)
	hn.store.failGetViewerItem = errBoom
	wantBody(t, "archive", putJSON(hn, "/api/items/1/archive", `{"archived":true}`, ""), 500, `{"error":"internal"}`)
	if hn.store.itemMembers[0].ArchivedAt.Valid {
		t.Fatal("an archive whose re-read failed left its write")
	}
}

func TestArchiveNeverTakesTheItemLock(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "a", testEmail, 0, false)
	if rec := putJSON(hn, "/api/items/1/archive", `{"archived":true}`, ""); rec.Code != 200 || hn.store.lockItemCalls != 0 {
		t.Fatalf("archive = %d, LockItem calls %d; want 200 and 0", rec.Code, hn.store.lockItemCalls)
	}
}

// The fake refuses ListViewerPositions without a preceding lock, so this proves the handler's call order.
func TestFakeRefusesListBeforeLock(t *testing.T) {
	s := newFakeStore()
	if _, err := s.ListViewerPositions(t.Context(), testEmail); err != errListBeforeLock {
		t.Fatalf("list before lock err = %v, want errListBeforeLock", err)
	}
}

// TestPositionRoutesPrecedence proves Chi routes the two sub-paths to their handlers and that /items/position is read
// as an item id (404 from the update handler's path-id check, no store call).
func TestPositionRoutesPrecedence(t *testing.T) {
	hn := newHarness(t)
	seedOrder(hn, 2)
	if rec := putJSON(hn, "/api/items/1/position", `{"before_id":null}`, ""); rec.Code != 200 || len(idsOf(t, rec.Body.String())) != 2 {
		t.Fatalf("position route = %d %q", rec.Code, rec.Body.String())
	}
	var one testItem
	rec := putJSON(hn, "/api/items/1/archive", `{"archived":true}`, "")
	decode(t, rec.Body.String(), &one)
	if rec.Code != 200 || one.ID != 1 || !one.Archived {
		t.Fatalf("archive route = %d %q", rec.Code, rec.Body.String())
	}
	calls := hn.store.storeCalls
	wantBody(t, "/items/position", putJSON(hn, "/api/items/position", itemBody(), ""), 404, `{"error":"not_found"}`)
	if hn.store.storeCalls != calls || hn.store.lockItemCalls != 0 {
		t.Fatalf("PUT /api/items/position reached the store")
	}
}

func TestReorder(t *testing.T) {
	ids := []int64{5, 6, 7}
	two := int64(7)
	if out, found, stale := reorder(ids, 5, &two); !found || stale || !slices.Equal(out, []int64{6, 5, 7}) {
		t.Fatalf("reorder = %v %v %v", out, found, stale)
	}
	if !slices.Equal(ids, []int64{5, 6, 7}) {
		t.Fatalf("reorder mutated its input: %v", ids)
	}
	if _, found, _ := reorder(ids, 9, nil); found {
		t.Fatal("an absent id was found")
	}
	gone := int64(99)
	if _, found, stale := reorder(ids, 5, &gone); !found || !stale {
		t.Fatal("an absent before_id was not stale")
	}
}
