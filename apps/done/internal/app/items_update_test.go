package app

import (
	"net/http/httptest"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

const otherEmail = "other@example.test"

func putItem(hn *harness, path, body string, email string) *httptest.ResponseRecorder {
	hn.t.Helper()
	r := req{method: "PUT", path: path, json: true, body: body}
	if email != "" {
		r.header = map[string]string{"X-Test-Email": email}
	}
	return hn.do(r)
}

// seedUpdatable seeds item 1 (once, none) with testEmail as its member.
func seedUpdatable(hn *harness) { seedViewerItem(hn.store, 1, "Old", testEmail, 0, false) }

func TestUpdateItemWholeItemRoundTrip(t *testing.T) {
	hn := newHarness(t)
	seedUpdatable(hn)
	rec := putItem(hn, "/api/items/1",
		`{"name":"  New  ","emoji":" y ","color":4,"mode":"counts","target_kind":"days","target_value":3,"daily_goal":10}`, "")
	wantBody(t, "PUT", rec, 200,
		`{"id":1,"name":"New","emoji":"y","color":4,"mode":"counts","target_kind":"days","target_value":3,"daily_goal":10,"sharing_mode":"each","archived":false,"has_logs":false}`)
	got := hn.do(req{method: "GET", path: "/api/items/1"})
	if got.Body.String() != rec.Body.String() {
		t.Fatalf("GET after PUT = %q, want the PUT body %q", got.Body.String(), rec.Body.String())
	}
}

func TestUpdateItemKeepsSharingModeAndMembership(t *testing.T) {
	hn := newHarness(t)
	hn.store.seedItem(db.Item{ID: 1, Name: "Old", Emoji: "x", Mode: "once", TargetKind: "none", SharingMode: "together"})
	hn.store.seedItemMember(db.ItemMember{ItemID: 1, Email: testEmail, Position: 3})
	if rec := putItem(hn, "/api/items/1", itemBody(), ""); rec.Code != 200 {
		t.Fatalf("PUT = %d %q", rec.Code, rec.Body.String())
	}
	if it := hn.store.items[1]; it.SharingMode != "together" {
		t.Fatalf("sharing_mode = %q, want together untouched", it.SharingMode)
	}
	if len(hn.store.itemMembers) != 1 || hn.store.itemMembers[0].Position != 3 {
		t.Fatalf("members changed: %+v", hn.store.itemMembers)
	}
}

func TestUpdateItemModeChangeWithoutLogsSucceeds(t *testing.T) {
	hn := newHarness(t)
	seedUpdatable(hn)
	rec := putItem(hn, "/api/items/1", `{"name":"Walk","emoji":"x","color":1,"mode":"counts","target_kind":"none"}`, "")
	if rec.Code != 200 || hn.store.items[1].Mode != "counts" {
		t.Fatalf("mode change = %d %q, stored mode %q", rec.Code, rec.Body.String(), hn.store.items[1].Mode)
	}
}

func TestUpdateItemModeLockedByAnyLogRow(t *testing.T) {
	for name, l := range map[string]db.Log{
		"counted row":   {ItemID: 1, Email: testEmail, Count: 2},
		"note-only row": {ItemID: 1, Email: otherEmail, Count: 0, Note: pgtype.Text{String: "x", Valid: true}},
	} {
		hn := newHarness(t)
		seedUpdatable(hn)
		hn.store.seedLog(l)
		before := hn.store.items[1]
		rec := putItem(hn, "/api/items/1", `{"name":"Changed","emoji":"x","color":1,"mode":"counts","target_kind":"none"}`, "")
		wantBody(t, name, rec, 409, `{"error":"mode_locked"}`)
		if hn.store.items[1] != before {
			t.Errorf("%s changed the item: %+v -> %+v", name, before, hn.store.items[1])
		}
	}
}

func TestUpdateItemSameModeWithLogsSucceeds(t *testing.T) {
	hn := newHarness(t)
	seedUpdatable(hn)
	hn.store.seedLog(db.Log{ItemID: 1, Email: testEmail, Count: 2})
	rec := putItem(hn, "/api/items/1", `{"name":"Renamed","emoji":"z","color":3,"mode":"once","target_kind":"days","target_value":5}`, "")
	if rec.Code != 200 || hn.store.items[1].Name != "Renamed" {
		t.Fatalf("same-mode edit with logs = %d %q", rec.Code, rec.Body.String())
	}
	var got testItem
	decode(t, rec.Body.String(), &got)
	if !got.HasLogs {
		t.Fatalf("has_logs = false, want true in %q", rec.Body.String())
	}
}

func TestUpdateItemNonMemberAndMissingAre404(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "theirs", otherEmail, 0, false)
	var bodies []string
	for name, path := range map[string]string{
		"non-member": "/api/items/1", "missing": "/api/items/99", "non-numeric": "/api/items/abc", "zero": "/api/items/0",
		"plus": "/api/items/+1", "leading zero": "/api/items/01",
	} {
		rec := putItem(hn, path, itemBody(), "")
		wantBody(t, name, rec, 404, `{"error":"not_found"}`)
		bodies = append(bodies, rec.Body.String())
	}
	for _, b := range bodies[1:] {
		if b != bodies[0] {
			t.Fatalf("404 bodies differ: %q vs %q", b, bodies[0])
		}
	}
	if it := hn.store.items[1]; it.Name != "theirs" {
		t.Fatalf("non-member PUT changed the item: %+v", it)
	}
}

func TestUpdateItemInvalidBodyIs400BeforeAnyLock(t *testing.T) {
	for name, c := range map[string]struct{ body, want string }{
		"total on once":    {`{"name":"a","emoji":"x","color":1,"mode":"once","target_kind":"total","target_value":5}`, `{"error":"invalid","field":"target_kind"}`},
		"bad name":         {`{"name":"  ","emoji":"x","color":1,"mode":"once","target_kind":"none"}`, `{"error":"invalid","field":"name"}`},
		"unknown key":      {`{"sharing_mode":"each","name":"a","emoji":"x","color":1,"mode":"once","target_kind":"none"}`, `{"error":"invalid","field":"sharing_mode"}`},
		"invalid utf8":     {"{\"name\":\"a\xffb\",\"emoji\":\"x\",\"color\":1,\"mode\":\"once\",\"target_kind\":\"none\"}", `{"error":"invalid"}`},
		"not an object":    {`[]`, `{"error":"invalid"}`},
		"missing required": {`{"name":"a","emoji":"x","color":1,"mode":"once"}`, `{"error":"invalid","field":"target_kind"}`},
	} {
		hn := newHarness(t)
		seedUpdatable(hn)
		before := hn.store.items[1]
		wantBody(t, name, putItem(hn, "/api/items/1", c.body, ""), 400, c.want)
		if hn.store.lockItemCalls != 0 || hn.store.storeCalls != 0 {
			t.Errorf("%s reached the store: %d LockItem, %d store calls", name, hn.store.lockItemCalls, hn.store.storeCalls)
		}
		if hn.store.items[1] != before {
			t.Errorf("%s changed the item", name)
		}
	}
}

func TestUpdateItemInvalidBodyForNonMemberStill400(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "theirs", otherEmail, 0, false)
	wantBody(t, "PUT", putItem(hn, "/api/items/1", `{}`, ""), 400, `{"error":"invalid","field":"name"}`)
}

func TestUpdateItemTakesTheItemLockFirst(t *testing.T) {
	hn := newHarness(t)
	seedUpdatable(hn)
	if rec := putItem(hn, "/api/items/1", itemBody(), ""); rec.Code != 200 {
		t.Fatalf("PUT = %d", rec.Code)
	}
	if hn.store.lockItemCalls != 1 {
		t.Fatalf("LockItem calls = %d, want 1", hn.store.lockItemCalls)
	}
}

func TestUpdateItemAnyMemberMayEditLastWriteWins(t *testing.T) {
	hn := newHarness(t)
	seedUpdatable(hn)
	hn.store.seedItemMember(db.ItemMember{ItemID: 1, Email: otherEmail, Position: 5})
	first := putItem(hn, "/api/items/1", `{"name":"First","emoji":"a","color":1,"mode":"once","target_kind":"none"}`, "")
	second := putItem(hn, "/api/items/1", `{"name":"Second","emoji":"b","color":2,"mode":"once","target_kind":"days","target_value":4}`, otherEmail)
	if first.Code != 200 || second.Code != 200 {
		t.Fatalf("PUTs = %d, %d (%q)", first.Code, second.Code, second.Body.String())
	}
	var got testItem
	decode(t, second.Body.String(), &got)
	if got.Name != "Second" || got.Emoji != "b" || got.Color != 2 || got.TargetKind != "days" || got.TargetValue == nil || *got.TargetValue != 4 {
		t.Fatalf("second PUT answer = %+v, want the second whole item", got)
	}
	if it := hn.store.items[1]; it.Name != "Second" || it.Emoji != "b" || it.Color != 2 {
		t.Fatalf("stored = %+v, want the second write", it)
	}
}

func TestUpdateItemReturnsViewersOwnArchivedFlag(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "Old", testEmail, 0, true)
	var got testItem
	rec := putItem(hn, "/api/items/1", itemBody(), "")
	decode(t, rec.Body.String(), &got)
	if rec.Code != 200 || !got.Archived {
		t.Fatalf("PUT = %d %q, want 200 archived true", rec.Code, rec.Body.String())
	}
}

func TestUpdateItemCheckViolationIs400(t *testing.T) {
	hn := newHarness(t)
	seedUpdatable(hn)
	hn.store.failUpdateItem = &pgconn.PgError{Code: "23514", ConstraintName: "items_target_check"}
	wantBody(t, "PUT", putItem(hn, "/api/items/1", itemBody(), ""), 400, `{"error":"invalid"}`)
	hn.store.failUpdateItem = &pgconn.PgError{Code: "23514", ConstraintName: "other_check"}
	wantBody(t, "PUT", putItem(hn, "/api/items/1", itemBody(), ""), 500, `{"error":"internal"}`)
	hn.store.failUpdateItem = errBoom
	wantBody(t, "PUT", putItem(hn, "/api/items/1", itemBody(), ""), 500, `{"error":"internal"}`)
}

func TestUpdateItemFailureRollsBack(t *testing.T) {
	hn := newHarness(t)
	seedUpdatable(hn)
	// The write succeeds, the re-read after it fails: the transaction must undo the write.
	hn.store.failAfterUpdate = errBoom
	before := hn.store.items[1]
	wantBody(t, "PUT", putItem(hn, "/api/items/1", `{"name":"Changed","emoji":"x","color":1,"mode":"once","target_kind":"none"}`, ""), 500, `{"error":"internal"}`)
	if hn.store.items[1] != before {
		t.Fatalf("a failed update left the write: %+v", hn.store.items[1])
	}
}

func TestUpdateItemWithoutJSONContentTypeIs415(t *testing.T) {
	hn := newHarness(t)
	seedUpdatable(hn)
	if rec := hn.do(req{method: "PUT", path: "/api/items/1", body: itemBody()}); rec.Code != 415 {
		t.Fatalf("PUT without content type = %d, want 415", rec.Code)
	}
}
