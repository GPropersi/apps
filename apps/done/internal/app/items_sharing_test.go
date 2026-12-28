package app

import (
	"testing"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

func seedSharable(hn *harness) {
	hn.store.seedItem(db.Item{ID: 1, Name: "Walk", Emoji: "x", Mode: "once", TargetKind: "none", SharingMode: "each"})
	hn.store.seedItemMember(db.ItemMember{ItemID: 1, Email: testEmail, Position: 0})
	hn.store.seedItemMember(db.ItemMember{ItemID: 1, Email: otherEmail, Position: 0})
}

func TestSetSharingModeReturnsReReadItemForBothValuesAndSame(t *testing.T) {
	hn := newHarness(t)
	seedSharable(hn)
	for _, c := range []struct{ body, mode string }{
		{`{"sharing_mode":"together"}`, "together"},
		{`{"sharing_mode":"together"}`, "together"}, // the current value is still a 200
		{`{"sharing_mode":"each"}`, "each"},
	} {
		rec := putItem(hn, "/api/items/1/sharing", c.body, "")
		wantBody(t, "PUT sharing", rec, 200,
			`{"id":1,"name":"Walk","emoji":"x","color":0,"mode":"once","target_kind":"none","target_value":null,"daily_goal":null,"sharing_mode":"`+c.mode+`","archived":false,"has_logs":false}`)
		if hn.store.items[1].SharingMode != c.mode {
			t.Fatalf("stored = %q, want %q", hn.store.items[1].SharingMode, c.mode)
		}
	}
}

func TestSetSharingModeAnyMemberMaySwitch(t *testing.T) {
	hn := newHarness(t)
	seedSharable(hn)
	if rec := putItem(hn, "/api/items/1/sharing", `{"sharing_mode":"together"}`, otherEmail); rec.Code != 200 {
		t.Fatalf("PUT by the other member = %d %q", rec.Code, rec.Body.String())
	}
	if hn.store.lockItemCalls != 1 {
		t.Fatalf("LockItem calls = %d, want 1", hn.store.lockItemCalls)
	}
}

func TestSetSharingModeInvalidBodyIs400BeforeAnyLock(t *testing.T) {
	for name, c := range map[string]struct{ body, want string }{
		"unknown value": {`{"sharing_mode":"all"}`, `{"error":"invalid","field":"sharing_mode"}`},
		"null":          {`{"sharing_mode":null}`, `{"error":"invalid","field":"sharing_mode"}`},
		"number":        {`{"sharing_mode":1}`, `{"error":"invalid","field":"sharing_mode"}`},
		"empty string":  {`{"sharing_mode":""}`, `{"error":"invalid","field":"sharing_mode"}`},
		"wrong case":    {`{"sharing_mode":"Each"}`, `{"error":"invalid","field":"sharing_mode"}`},
		"array value":   {`{"sharing_mode":["each"]}`, `{"error":"invalid","field":"sharing_mode"}`},
		"missing key":   {`{}`, `{"error":"invalid","field":"sharing_mode"}`},
		"unknown key":   {`{"sharing_mode":"each","name":"a"}`, `{"error":"invalid","field":"name"}`},
	} {
		hn := newHarness(t)
		seedSharable(hn)
		wantBody(t, name, putItem(hn, "/api/items/1/sharing", c.body, ""), 400, c.want)
		if hn.store.lockItemCalls != 0 || hn.store.storeCalls != 0 {
			t.Errorf("%s reached the store", name)
		}
	}
}

func TestSetSharingModeNonMemberAndBadIDAre404(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "theirs", otherEmail, 0, false)
	for name, path := range map[string]string{
		"non-member": "/api/items/1/sharing", "missing": "/api/items/99/sharing", "non-numeric": "/api/items/abc/sharing", "zero": "/api/items/0/sharing",
	} {
		wantBody(t, name, putItem(hn, path, `{"sharing_mode":"together"}`, ""), 404, `{"error":"not_found"}`)
	}
	wantBody(t, "bad id with bad body", putItem(hn, "/api/items/abc/sharing", `{}`, ""), 404, `{"error":"not_found"}`)
	if hn.store.items[1].SharingMode != "each" {
		t.Fatalf("non-member PUT changed the item: %+v", hn.store.items[1])
	}
}

func TestWholeItemPutStillRejectsSharingModeAndKeepsIt(t *testing.T) {
	hn := newHarness(t)
	seedSharable(hn)
	if rec := putItem(hn, "/api/items/1/sharing", `{"sharing_mode":"together"}`, ""); rec.Code != 200 {
		t.Fatalf("sharing PUT = %d", rec.Code)
	}
	wantBody(t, "whole PUT with sharing_mode", putItem(hn, "/api/items/1",
		`{"sharing_mode":"each","name":"a","emoji":"x","color":1,"mode":"once","target_kind":"none"}`, ""), 400, `{"error":"invalid","field":"sharing_mode"}`)
	if rec := putItem(hn, "/api/items/1", itemBody(), ""); rec.Code != 200 {
		t.Fatalf("whole PUT = %d", rec.Code)
	}
	if got := hn.store.items[1].SharingMode; got != "together" {
		t.Fatalf("sharing_mode after whole PUT = %q, want together", got)
	}
}

func TestSetSharingModeFailureRollsBack(t *testing.T) {
	hn := newHarness(t)
	seedSharable(hn)
	hn.store.failAfterSharing = errBoom // the write succeeds, the re-read fails
	wantBody(t, "PUT", putItem(hn, "/api/items/1/sharing", `{"sharing_mode":"together"}`, ""), 500, `{"error":"internal"}`)
	if got := hn.store.items[1].SharingMode; got != "each" {
		t.Fatalf("a failed switch left the write: %q", got)
	}
	hn.store.failSetItemSharingMode = errBoom
	wantBody(t, "PUT", putItem(hn, "/api/items/1/sharing", `{"sharing_mode":"together"}`, ""), 500, `{"error":"internal"}`)
	if got := hn.store.items[1].SharingMode; got != "each" {
		t.Fatalf("a failed write changed the mode: %q", got)
	}
}

func TestSetSharingModeWithoutJSONContentTypeIs415(t *testing.T) {
	hn := newHarness(t)
	seedSharable(hn)
	if rec := hn.do(req{method: "PUT", path: "/api/items/1/sharing", body: `{"sharing_mode":"together"}`}); rec.Code != 415 {
		t.Fatalf("PUT without content type = %d, want 415", rec.Code)
	}
}
