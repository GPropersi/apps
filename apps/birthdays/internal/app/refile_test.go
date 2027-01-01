package app

import (
	"fmt"
	"net/http/httptest"
	"slices"
	"testing"
)

// The re-file API for an owner, bulk on owned ids and the kind_overrides cleanup on kind delete.

func kindPath(id int64) string { return fmt.Sprintf("/api/birthdays/%d/kind", id) }

func (hn *harness) uid(email string) int64 {
	hn.t.Helper()
	u, ok := hn.store.users[email]
	if !ok {
		hn.t.Fatalf("no user %s yet", email)
	}
	return u.ID
}

func (hn *harness) refile(email string, id, kind int64) *httptest.ResponseRecorder {
	hn.t.Helper()
	return hn.as(email, "PUT", kindPath(id), fmt.Sprintf(`{"kind_id":%d}`, kind))
}

// view is the date as the viewer sees it.
func (hn *harness) view(email string, id int64) bday {
	hn.t.Helper()
	d, code := hn.detail(email, id)
	if code != 200 {
		hn.t.Fatalf("detail %d as %s = %d", id, email, code)
	}
	return d.Birthday
}

func (hn *harness) wantView(email string, id, kind int64, source string) {
	hn.t.Helper()
	b := hn.view(email, id)
	if b.Kind.ID != kind || b.KindSource != source {
		hn.t.Errorf("%s sees date %d as kind %d (%s), want %d (%s)", email, id, b.Kind.ID, b.KindSource, kind, source)
	}
}

func TestRefileOwnerChangesStoredKind(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(bob, sam)
	rec := hn.refile(bob, d.ID, kindAnniversaryID)
	hn.wantStatus(rec, 200, "")
	var got struct {
		Birthday bday `json:"birthday"`
	}
	decode(t, rec.Body.String(), &got)
	if got.Birthday.Kind.ID != kindAnniversaryID || got.Birthday.KindSource != "owner" {
		t.Errorf("owner re-file response = %+v", got.Birthday)
	}
	hn.wantKinds(kindAnniversaryID, d.ID)
	hn.wantView(bob, d.ID, kindAnniversaryID, "owner")
	if len(hn.store.overrides) != 0 {
		t.Errorf("owner re-file stored overrides: %v", hn.store.overrides)
	}
	hn.wantStatus(hn.as(bob, "DELETE", kindPath(d.ID), ""), 204, "") // nothing to clear
}

func TestRefileNonOwnerIsNotFound(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(bob, sam)
	hn.wantStatus(hn.as(alice, "GET", "/api/me", ""), 200, "") // makes the user exist
	hn.wantStatus(hn.refile(alice, d.ID, kindAnniversaryID), 404, "not_found")
	hn.wantStatus(hn.as(alice, "DELETE", kindPath(d.ID), ""), 404, "not_found")
	hn.wantKinds(kindBirthdayID, d.ID)
	if len(hn.store.overrides) != 0 {
		t.Errorf("a non-owner re-file stored overrides: %v", hn.store.overrides)
	}
}

func TestRefileCreateReportsOwnerMarker(t *testing.T) {
	hn := newHarness(t)
	if d := hn.create(alice, sam); d.KindSource != "owner" {
		t.Errorf("create kind_source = %q", d.KindSource)
	}
}

func TestRefileTargetAndBodyCases(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(alice, sam)
	mine := hn.create(alice, sam)
	foreign := hn.mkKind(bob, "Cats", 0)
	hidden := hn.create(bob, sam) // alice does not own it
	cases := []struct {
		name, method string
		id           int64
		body         string
		status       int
		code         string
	}{
		{"Other kinds", "PUT", d.ID, `{"kind_id":3}`, 400, "invalid_kind_target"},
		{"Other kinds on a second date", "PUT", mine.ID, `{"kind_id":3}`, 400, "invalid_kind_target"},
		{"foreign custom", "PUT", d.ID, fmt.Sprintf(`{"kind_id":%d}`, foreign.ID), 404, "kind_not_found"},
		{"missing kind", "PUT", d.ID, `{"kind_id":9999}`, 404, "kind_not_found"},
		{"zero kind", "PUT", d.ID, `{"kind_id":0}`, 404, "kind_not_found"},
		{"missing kind_id", "PUT", d.ID, `{}`, 400, "invalid_kind_target"},
		{"null kind_id", "PUT", d.ID, `{"kind_id":null}`, 400, "invalid_kind_target"},
		{"string kind_id", "PUT", d.ID, `{"kind_id":"1"}`, 400, "invalid_kind_target"},
		{"float kind_id", "PUT", d.ID, `{"kind_id":1.5}`, 400, "invalid_kind_target"},
		{"not an object", "PUT", d.ID, `[1]`, 400, "invalid_kind_target"},
		{"malformed", "PUT", d.ID, `{"kind_id":`, 400, "invalid_kind_target"},
		{"malformed body on a foreign date: body first", "PUT", hidden.ID, `{"kind_id":"x"}`, 400, "invalid_kind_target"},
		{"foreign date, valid body", "PUT", hidden.ID, `{"kind_id":1}`, 404, "not_found"},
		{"missing date", "PUT", 9999, `{"kind_id":1}`, 404, "not_found"},
		{"foreign date delete", "DELETE", hidden.ID, "", 404, "not_found"},
		{"missing date delete", "DELETE", 9999, "", 404, "not_found"},
	}
	for _, c := range cases {
		rec := hn.as(alice, c.method, kindPath(c.id), c.body)
		if rec.Code != c.status {
			t.Errorf("%s: %d %s, want %d %s", c.name, rec.Code, rec.Body.String(), c.status, c.code)
			continue
		}
		hn.wantStatus(rec, c.status, c.code)
	}
	if len(hn.store.overrides) != 0 {
		t.Errorf("refusals stored overrides: %v", hn.store.overrides)
	}
	hn.wantKinds(kindBirthdayID, mine.ID, d.ID)
	hn.wantStatus(hn.as(alice, "PUT", "/api/birthdays/abc/kind", `{"kind_id":1}`), 404, "not_found")
}

func TestRefileOwnerLocksUserOnly(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(bob, sam)
	var log []string
	hn.store.lockLog = &log
	hn.wantStatus(hn.refile(bob, d.ID, kindAnniversaryID), 200, "")
	want := []string{fmt.Sprintf("lock-user:%d", hn.uid(bob))}
	if !slices.Equal(log, want) {
		t.Errorf("owner lock order = %v, want %v", log, want)
	}
}

func TestRefileOwnerDateVanishes(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(alice, sam)
	hn.store.failSetKindShort = true // the owner-scoped update matches 0 rows
	hn.wantStatus(hn.refile(alice, d.ID, kindAnniversaryID), 404, "not_found")
	hn.store.failSetKindShort = false
	hn.store.rereadGone = true // the write lands, the re-read finds nothing
	hn.wantStatus(hn.refile(alice, d.ID, kindAnniversaryID), 404, "not_found")
}

func TestRefileStoreFailures(t *testing.T) {
	hn := newHarness(t)
	own := hn.create(alice, sam)
	hn.store.failSetKind = errBoom
	hn.wantStatus(hn.refile(alice, own.ID, kindAnniversaryID), 500, "internal")
	hn.wantKinds(kindBirthdayID, own.ID)
	hn.store.failSetKind = nil
	hn.store.failDeleteOverride = errBoom
	hn.wantStatus(hn.as(alice, "DELETE", kindPath(own.ID), ""), 500, "internal")
	if len(hn.store.overrides) != 0 {
		t.Errorf("failed re-file left overrides: %v", hn.store.overrides)
	}
}

func TestBulkOwnedIDsWriteStoredKind(t *testing.T) {
	hn := newHarness(t)
	a, b := hn.create(alice, sam), hn.create(alice, sam)
	pets := hn.mkKind(alice, "Pets", 0)
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(pets.ID, a.ID, b.ID)), 204, "")
	hn.wantKinds(pets.ID, a.ID, b.ID)
	if len(hn.store.overrides) != 0 {
		t.Errorf("overrides stored: %v", hn.store.overrides)
	}
}

func TestBulkForeignIDAmongOwnedChangesNothing(t *testing.T) {
	hn := newHarness(t)
	mine := hn.create(alice, sam)
	hidden := hn.create(bob, sam)
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindAnniversaryID, mine.ID, hidden.ID)), 404, "not_found")
	hn.wantKinds(kindBirthdayID, mine.ID, hidden.ID)
	if len(hn.store.overrides) != 0 {
		t.Errorf("overrides stored: %v", hn.store.overrides)
	}
}

// kindDeleteSetup is alice's custom kind with a kind_overrides row of hers on bob's date pointing at it (seeded in the
// fake: the delete cleanup still repoints and removes such rows), plus a kind rule.
func kindDeleteSetup(hn *harness) (pets kindT) {
	d := hn.create(bob, sam)
	hn.wantStatus(hn.as(alice, "GET", "/api/me", ""), 200, "") // makes the user exist
	pets = hn.mkKind(alice, "Pets", 0)
	hn.store.overrides = append(hn.store.overrides, fOverride{UserID: hn.uid(alice), BirthdayID: d.ID, KindID: pets.ID})
	hn.store.kindRoutes = append(hn.store.kindRoutes, fKindRoute{UserID: hn.uid(alice), KindID: pets.ID, Ntfy: "own"})
	return pets
}

func (hn *harness) wantRouting(overrides, routes int) {
	hn.t.Helper()
	if len(hn.store.overrides) != overrides || len(hn.store.kindRoutes) != routes {
		hn.t.Errorf("overrides %d routes %d, want %d and %d", len(hn.store.overrides), len(hn.store.kindRoutes), overrides, routes)
	}
}

func (hn *harness) wantOverrideKind(kind int64) {
	hn.t.Helper()
	if len(hn.store.overrides) != 1 || hn.store.overrides[0].KindID != kind {
		hn.t.Errorf("overrides = %v, want one pointing at kind %d", hn.store.overrides, kind)
	}
}

func TestKindDeleteWithTargetRepointsOverrides(t *testing.T) {
	hn := newHarness(t)
	pets := kindDeleteSetup(hn)
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/kinds/%d", pets.ID), `{"target_kind_id":2}`), 204, "")
	hn.wantOverrideKind(kindAnniversaryID)
	hn.wantRouting(1, 0)
}

func TestKindDeleteWithoutTargetRemovesOverridesAndRules(t *testing.T) {
	hn := newHarness(t)
	pets := kindDeleteSetup(hn) // no dates of alice's own use the kind
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/kinds/%d", pets.ID), ``), 204, "")
	hn.wantRouting(0, 0)
}

func TestKindDeleteRefusalsLeaveOverridesAndRules(t *testing.T) {
	hn := newHarness(t)
	pets := kindDeleteSetup(hn)
	hn.wantStatus(hn.as(alice, "DELETE", "/api/kinds/9999", ``), 404, "kind_not_found")
	hn.wantRouting(1, 1)
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/kinds/%d", pets.ID), `{"target_kind_id":3}`), 400, "invalid_kind_target")
	hn.wantRouting(1, 1)
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/kinds/%d", pets.ID), `{"target_kind_id":9999}`), 400, "invalid_kind_target")
	hn.wantRouting(1, 1)
	// A kind that still has dates, deleted without a target.
	own := hn.create(alice, sam)
	hn.setKind(own.ID, pets.ID)
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/kinds/%d", pets.ID), ``), 400, "invalid_kind_target")
	hn.wantRouting(1, 1)
	hn.wantOverrideKind(pets.ID)
}

func TestKindDeleteCleanupFailureRestoresEverything(t *testing.T) {
	cases := []struct {
		name, body string
		set        func(*fakeStore)
	}{
		{"repoint", `{"target_kind_id":2}`, func(s *fakeStore) { s.failRepointOverrides = errBoom }},
		{"override delete", ``, func(s *fakeStore) { s.failDeleteOverridesForKind = errBoom }},
		{"kind rules, after the overrides", ``, func(s *fakeStore) { s.failDeleteKindRoute = errBoom }},
	}
	for _, c := range cases {
		hn := newHarness(t)
		pets := kindDeleteSetup(hn)
		c.set(hn.store)
		hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/kinds/%d", pets.ID), c.body), 500, "internal")
		hn.wantRouting(1, 1)
		hn.wantOverrideKind(pets.ID)
	}
}
