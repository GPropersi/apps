package app

import (
	"net/http/httptest"
	"testing"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

func deleteMember(hn *harness, id int, body, as string) *httptest.ResponseRecorder {
	hn.t.Helper()
	return hn.do(req{method: "DELETE", path: membersURL(id), body: body, json: true, header: map[string]string{"X-Test-Email": as}})
}

func TestRemoveMemberDeletesOnlyThatMembersRows(t *testing.T) {
	hn := newHarness(t)
	seedLeavable(hn)
	seedViewerItem(hn.store, 2, "other", otherEmail, 3, false)
	seedViewerItem(hn.store, 3, "other2", otherEmail, 8, false)
	rec := deleteMember(hn, 1, `{"email":"  `+otherEmail+`  "}`, testEmail)
	wantBody(t, "remove", rec, 200, `{"members":[{"email":"`+testEmail+`","pending":false}]}`)
	for _, m := range hn.store.itemMembers {
		if m.ItemID == 1 && m.Email == otherEmail {
			t.Fatalf("the removed member's row remains: %+v", m)
		}
	}
	if len(hn.store.logs) != 1 || hn.store.logs[0].Email != testEmail || len(hn.store.appliedOps) != 1 || hn.store.appliedOps[0].Email != testEmail {
		t.Fatalf("rows after remove: logs %+v ops %+v, want only the viewer's", hn.store.logs, hn.store.appliedOps)
	}
	if len(hn.store.items) != 3 {
		t.Fatalf("items = %d, a remove must keep the item", len(hn.store.items))
	}
	got := map[int64]int64{}
	for _, m := range hn.store.itemMembers {
		if m.Email == otherEmail {
			got[m.ItemID] = m.Position
		}
	}
	if len(got) != 2 || got[2] != 0 || got[3] != 1 {
		t.Fatalf("removed member's other positions = %v, want 0 and 1", got)
	}
	wantBody(t, "removed GET", getAs(hn, "/api/items/1", otherEmail), 404, `{"error":"not_found"}`)
	wantBody(t, "removed members", getAs(hn, "/api/items/1/members", otherEmail), 404, `{"error":"not_found"}`)
}

func TestRemovePendingMemberAndRepeatIsNoop(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "Walk", testEmail, 0, false)
	hn.store.seedItemMember(db.ItemMember{ItemID: 1, Email: "invitee@example.test"})
	want := `{"members":[{"email":"` + testEmail + `","pending":false}]}`
	wantBody(t, "remove pending", deleteMember(hn, 1, `{"email":"Invitee@Example.test"}`, testEmail), 200, want)
	wantBody(t, "repeat", deleteMember(hn, 1, `{"email":"invitee@example.test"}`, testEmail), 200, want)
	wantBody(t, "never a member", deleteMember(hn, 1, `{"email":"nobody@example.test"}`, testEmail), 200, want)
	if len(hn.store.itemMembers) != 1 || len(hn.store.items) != 1 {
		t.Fatalf("rows changed: members %d items %d", len(hn.store.itemMembers), len(hn.store.items))
	}
}

func TestRemoveMemberNonMemberEmailWritesNothing(t *testing.T) {
	hn := newHarness(t)
	seedLeavable(hn)
	seedViewerItem(hn.store, 2, "x", "ghost@example.test", 0, false) // the ghost is a member of another item only
	deleteMember(hn, 1, `{"email":"ghost@example.test"}`, testEmail)
	if len(hn.store.itemMembers) != 3 || len(hn.store.logs) != 2 || len(hn.store.appliedOps) != 2 {
		t.Fatalf("a no-op remove wrote: members %d logs %d ops %d", len(hn.store.itemMembers), len(hn.store.logs), len(hn.store.appliedOps))
	}
}

func TestRemoveMemberInvalidAndSelfWriteNothing(t *testing.T) {
	for name, c := range map[string]struct{ body, want string }{
		"self":        {`{"email":"` + testEmail + `"}`, `{"error":"invalid","field":"email"}`},
		"self case":   {`{"email":"  USER@Example.Test "}`, `{"error":"invalid","field":"email"}`},
		"no at":       {`{"email":"nope"}`, `{"error":"invalid","field":"email"}`},
		"empty":       {`{"email":""}`, `{"error":"invalid","field":"email"}`},
		"missing":     {`{}`, `{"error":"invalid","field":"email"}`},
		"null":        {`{"email":null}`, `{"error":"invalid","field":"email"}`},
		"wrong type":  {`{"email":5}`, `{"error":"invalid","field":"email"}`},
		"unknown key": {`{"email":"b@example.test","x":1}`, `{"error":"invalid","field":"x"}`},
		"not object":  {`[]`, `{"error":"invalid"}`},
	} {
		hn := newHarness(t)
		seedLeavable(hn)
		wantBody(t, name, deleteMember(hn, 1, c.body, testEmail), 400, c.want)
		if len(hn.store.itemMembers) != 2 || len(hn.store.logs) != 2 || hn.store.lockItemCalls != 0 {
			t.Errorf("%s reached the store or wrote", name)
		}
	}
}

func TestRemoveMemberNotFoundCases(t *testing.T) {
	hn := newHarness(t)
	seedLeavable(hn)
	wantBody(t, "non-member viewer", deleteMember(hn, 1, `{"email":"`+testEmail+`"}`, "stranger@example.test"), 404, `{"error":"not_found"}`)
	wantBody(t, "missing item", deleteMember(hn, 9, `{"email":"`+otherEmail+`"}`, testEmail), 404, `{"error":"not_found"}`)
	if rec := hn.do(req{method: "DELETE", path: "/api/items/abc/members", body: `{"email":"` + otherEmail + `"}`, json: true}); rec.Code != 404 {
		t.Errorf("bad id = %d, want 404", rec.Code)
	}
	if len(hn.store.itemMembers) != 2 || len(hn.store.logs) != 2 {
		t.Fatal("a 404 remove wrote")
	}
}

func TestRemoveMemberFailureInAnyCoreQueryRollsBack(t *testing.T) {
	for name, inject := range map[string]func(*fakeStore){
		"lock positions": func(s *fakeStore) { s.failLockViewerPositions = errBoom },
		"delete logs":    func(s *fakeStore) { s.failDeleteMemberLogs = errBoom },
		"delete ops":     func(s *fakeStore) { s.failDeleteMemberOps = errBoom },
		"delete member":  func(s *fakeStore) { s.failDeleteItemMember = errBoom },
		"list positions": func(s *fakeStore) { s.failListViewerPositions = errBoom },
		"set positions":  func(s *fakeStore) { s.failSetViewerPositions = errBoom },
	} {
		hn := newHarness(t)
		seedLeavable(hn)
		seedViewerItem(hn.store, 2, "other", otherEmail, 5, false)
		inject(hn.store)
		wantBody(t, name, deleteMember(hn, 1, `{"email":"`+otherEmail+`"}`, testEmail), 500, `{"error":"internal"}`)
		if len(hn.store.itemMembers) != 3 || len(hn.store.logs) != 2 || len(hn.store.appliedOps) != 2 {
			t.Errorf("%s: a failed remove left a write: members %d logs %d ops %d", name,
				len(hn.store.itemMembers), len(hn.store.logs), len(hn.store.appliedOps))
		}
		for _, m := range hn.store.itemMembers {
			if m.ItemID == 2 && m.Position != 5 {
				t.Errorf("%s: position = %d, want 5", name, m.Position)
			}
		}
	}
}

func TestRemoveMemberWithoutJSONContentTypeIs415(t *testing.T) {
	hn := newHarness(t)
	seedLeavable(hn)
	if rec := hn.do(req{method: "DELETE", path: membersURL(1), body: `{"email":"` + otherEmail + `"}`}); rec.Code != 415 {
		t.Fatalf("DELETE without content type = %d, want 415", rec.Code)
	}
	if len(hn.store.itemMembers) != 2 {
		t.Fatal("a 415 remove wrote")
	}
}
