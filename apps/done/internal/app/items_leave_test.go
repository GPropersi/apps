package app

import (
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

func deleteItem(hn *harness, path, body, email string) *httptest.ResponseRecorder {
	hn.t.Helper()
	r := req{method: "DELETE", path: path, json: true, body: body}
	if email != "" {
		r.header = map[string]string{"X-Test-Email": email}
	}
	return hn.do(r)
}

func getAs(hn *harness, path, email string) *httptest.ResponseRecorder {
	hn.t.Helper()
	r := req{method: "GET", path: path}
	if email != "" {
		r.header = map[string]string{"X-Test-Email": email}
	}
	return hn.do(r)
}

// seedLeavable seeds item 1 with testEmail and otherEmail as members, a log and an applied op for each.
func seedLeavable(hn *harness) {
	seedSharable(hn)
	for _, e := range []string{testEmail, otherEmail} {
		hn.store.seedLog(db.Log{ItemID: 1, Email: e})
		hn.store.seedAppliedOp(db.AppliedOp{ItemID: 1, Email: e, OpID: "op"})
	}
}

func TestLeaveSoloItemDeletesIt(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "Walk", testEmail, 0, false)
	hn.store.seedLog(db.Log{ItemID: 1, Email: testEmail})
	hn.store.seedAppliedOp(db.AppliedOp{ItemID: 1, Email: testEmail, OpID: "op"})
	wantBody(t, "DELETE", deleteItem(hn, "/api/items/1", "", ""), 200, `{"item_deleted":true}`)
	if len(hn.store.items) != 0 || len(hn.store.itemMembers) != 0 || len(hn.store.logs) != 0 || len(hn.store.appliedOps) != 0 {
		t.Fatalf("a solo leave left rows: items %d members %d logs %d ops %d",
			len(hn.store.items), len(hn.store.itemMembers), len(hn.store.logs), len(hn.store.appliedOps))
	}
	wantBody(t, "GET after leave", getAs(hn, "/api/items/1", ""), 404, `{"error":"not_found"}`)
	wantBody(t, "members after leave", getAs(hn, "/api/items/1/members", ""), 404, `{"error":"not_found"}`)
}

func TestLeaveWithAnotherMemberKeepsTheItemAndTheirRows(t *testing.T) {
	hn := newHarness(t)
	seedLeavable(hn)
	wantBody(t, "DELETE", deleteItem(hn, "/api/items/1", "{}", ""), 200, `{"item_deleted":false}`)
	if len(hn.store.items) != 1 || len(hn.store.itemMembers) != 1 || hn.store.itemMembers[0].Email != otherEmail {
		t.Fatalf("members after leave = %+v", hn.store.itemMembers)
	}
	if len(hn.store.logs) != 1 || hn.store.logs[0].Email != otherEmail || len(hn.store.appliedOps) != 1 || hn.store.appliedOps[0].Email != otherEmail {
		t.Fatalf("the other member's rows changed: logs %+v ops %+v", hn.store.logs, hn.store.appliedOps)
	}
	wantBody(t, "leaver GET", getAs(hn, "/api/items/1", ""), 404, `{"error":"not_found"}`)
	wantBody(t, "leaver members", getAs(hn, "/api/items/1/members", ""), 404, `{"error":"not_found"}`)
	wantBody(t, "other's members", getAs(hn, "/api/items/1/members", otherEmail), 200,
		`{"members":[{"email":"`+otherEmail+`","pending":false}]}`) // the request itself records the caller as a member
}

func TestLeaveWithOnlyAPendingInviteeKeepsTheItem(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "Walk", testEmail, 0, false)
	hn.store.seedItemMember(db.ItemMember{ItemID: 1, Email: "invitee@example.test", Position: 0})
	wantBody(t, "DELETE", deleteItem(hn, "/api/items/1", "", ""), 200, `{"item_deleted":false}`)
	if len(hn.store.items) != 1 || len(hn.store.itemMembers) != 1 || hn.store.itemMembers[0].Email != "invitee@example.test" {
		t.Fatalf("after leave: items %d members %+v, want the invitee's row only", len(hn.store.items), hn.store.itemMembers)
	}
}

func TestLeaveCompactsTheLeaversRemainingOrder(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "a", testEmail, 0, false)
	seedViewerItem(hn.store, 2, "b", testEmail, 4, true)
	seedViewerItem(hn.store, 3, "c", testEmail, 9, false)
	hn.store.seedItemMember(db.ItemMember{ItemID: 3, Email: otherEmail, Position: 6})
	wantBody(t, "DELETE", deleteItem(hn, "/api/items/2", "", ""), 200, `{"item_deleted":true}`)
	got := map[int64]int64{}
	for _, m := range hn.store.itemMembers {
		if m.Email == testEmail {
			got[m.ItemID] = m.Position
		}
	}
	if len(got) != 2 || got[1] != 0 || got[3] != 1 {
		t.Fatalf("positions after leave = %v, want item 1 at 0 and item 3 at 1", got)
	}
	for _, m := range hn.store.itemMembers {
		if m.Email == otherEmail && m.Position != 6 {
			t.Fatalf("another member's position changed: %+v", m)
		}
	}
}

func TestLeaveNonMemberAndBadIDAre404(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "theirs", otherEmail, 0, false)
	for name, path := range map[string]string{
		"non-member": "/api/items/1", "missing": "/api/items/99", "non-numeric": "/api/items/abc", "zero": "/api/items/0",
	} {
		wantBody(t, name, deleteItem(hn, path, "", ""), 404, `{"error":"not_found"}`)
	}
	if len(hn.store.itemMembers) != 1 || len(hn.store.items) != 1 {
		t.Fatal("a 404 leave changed rows")
	}
}

func TestLeaveBodyShapes(t *testing.T) {
	for name, body := range map[string]string{"zero-length": "", "whitespace": " \n\t ", "empty object": "{}", "spaced object": " { } "} {
		hn := newHarness(t)
		seedViewerItem(hn.store, 1, "Walk", testEmail, 0, false)
		wantBody(t, name, deleteItem(hn, "/api/items/1", body, ""), 200, `{"item_deleted":true}`)
	}
	for name, c := range map[string]struct{ body, want string }{
		"unknown key": {`{"x":1}`, `{"error":"invalid","field":"x"}`},
		"array":       {`[]`, `{"error":"invalid"}`},
		"null":        {`null`, `{"error":"invalid"}`},
		"bare text":   {`nope`, `{"error":"invalid"}`},
	} {
		hn := newHarness(t)
		seedViewerItem(hn.store, 1, "Walk", testEmail, 0, false)
		wantBody(t, name, deleteItem(hn, "/api/items/1", c.body, ""), 400, c.want)
		if len(hn.store.items) != 1 || hn.store.lockItemCalls != 0 {
			t.Errorf("%s reached the store", name)
		}
	}
}

type failingReader struct{}

func (failingReader) Read([]byte) (int, error) { return 0, errBoom }

func TestLeaveOverCapBodyIs413AndFailedReadIs400(t *testing.T) {
	over := `{"a":"` + strings.Repeat("x", maxBody) + `"}`
	for name, c := range map[string]struct {
		r    req
		code int
		want string
	}{
		"over cap":    {req{method: "DELETE", path: "/api/items/1", json: true, body: over}, 413, `{"error":"too_large"}`},
		"chunked cap": {req{method: "DELETE", path: "/api/items/1", json: true, body: over, chunk: true}, 413, `{"error":"too_large"}`},
		"failed read": {req{method: "DELETE", path: "/api/items/1", json: true, reader: failingReader{}}, 400, `{"error":"invalid"}`},
	} {
		hn := newHarness(t)
		seedViewerItem(hn.store, 1, "Walk", testEmail, 0, false)
		wantBody(t, name, hn.do(c.r), c.code, c.want)
		if len(hn.store.items) != 1 || len(hn.store.itemMembers) != 1 || hn.store.lockItemCalls != 0 {
			t.Errorf("%s reached the store", name)
		}
	}
}

func TestLeaveWithoutJSONContentTypeIs415(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "Walk", testEmail, 0, false)
	if rec := hn.do(req{method: "DELETE", path: "/api/items/1"}); rec.Code != 415 {
		t.Fatalf("DELETE without content type = %d, want 415", rec.Code)
	}
	if len(hn.store.items) != 1 || hn.store.lockItemCalls != 0 {
		t.Fatal("a 415 leave reached the store")
	}
}

func TestLeaveFailureInAnyCoreQueryRollsBackEveryEarlierDelete(t *testing.T) {
	for name, inject := range map[string]func(*fakeStore){
		"lock positions": func(s *fakeStore) { s.failLockViewerPositions = errBoom },
		"delete logs":    func(s *fakeStore) { s.failDeleteMemberLogs = errBoom },
		"delete ops":     func(s *fakeStore) { s.failDeleteMemberOps = errBoom },
		"delete member":  func(s *fakeStore) { s.failDeleteItemMember = errBoom },
		"list positions": func(s *fakeStore) { s.failListViewerPositions = errBoom },
		"set positions":  func(s *fakeStore) { s.failSetViewerPositions = errBoom },
		"delete item":    func(s *fakeStore) { s.failDeleteItem = errBoom },
	} {
		hn := newHarness(t)
		seedViewerItem(hn.store, 1, "Walk", testEmail, 0, false) // solo, so the core runs every step to DeleteItem
		seedViewerItem(hn.store, 2, "Other", testEmail, 1, false)
		hn.store.seedLog(db.Log{ItemID: 1, Email: testEmail})
		hn.store.seedAppliedOp(db.AppliedOp{ItemID: 1, Email: testEmail, OpID: "op"})
		inject(hn.store)
		wantBody(t, name, deleteItem(hn, "/api/items/1", "", ""), 500, `{"error":"internal"}`)
		if len(hn.store.items) != 2 || len(hn.store.itemMembers) != 2 || len(hn.store.logs) != 1 || len(hn.store.appliedOps) != 1 {
			t.Errorf("%s: a failed leave left a write: items %d members %d logs %d ops %d", name,
				len(hn.store.items), len(hn.store.itemMembers), len(hn.store.logs), len(hn.store.appliedOps))
		}
		for _, m := range hn.store.itemMembers {
			if m.ItemID == 2 && m.Position != 1 {
				t.Errorf("%s: position of the remaining item = %d, want 1", name, m.Position)
			}
		}
	}
}
