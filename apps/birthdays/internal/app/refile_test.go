package app

import (
	"fmt"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

// The per-viewer re-file API, bulk on shared ids and the cleanup on kind delete and share removal.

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

// sharedDate is a date bob owns (Birthday kind) shared with each recipient; every user has made a request.
func (hn *harness) sharedDate(to ...string) bday {
	hn.t.Helper()
	d := hn.create(bob, sam)
	for _, e := range to {
		hn.share(bob, d.ID, e)
		hn.wantStatus(hn.as(e, "GET", "/api/me", ""), 200, "") // makes the user exist
	}
	return d
}

func TestRefileOwnerVersusRecipient(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice, carol)
	pets := hn.mkKind(alice, "Pets", 0)

	rec := hn.refile(alice, d.ID, pets.ID)
	hn.wantStatus(rec, 200, "")
	var got struct {
		Birthday bday `json:"birthday"`
	}
	decode(t, rec.Body.String(), &got)
	if got.Birthday.Kind.ID != pets.ID || got.Birthday.KindSource != "refiled" || got.Birthday.OwnerKindName != "Birthday" {
		t.Errorf("recipient re-file response = %+v", got.Birthday)
	}
	hn.wantView(bob, d.ID, kindBirthdayID, "owner")
	hn.wantView(carol, d.ID, kindBirthdayID, "default")
	hn.wantKinds(kindBirthdayID, d.ID) // the stored kind is the owner's

	// The list carries the marker too.
	rec = hn.as(alice, "GET", "/api/birthdays", "")
	var list struct {
		Birthdays []bday `json:"birthdays"`
	}
	decode(t, rec.Body.String(), &list)
	if len(list.Birthdays) != 1 || list.Birthdays[0].KindSource != "refiled" {
		t.Errorf("list = %+v", list.Birthdays)
	}

	hn.wantStatus(hn.as(alice, "DELETE", kindPath(d.ID), ""), 204, "")
	hn.wantView(alice, d.ID, kindBirthdayID, "default")
	hn.wantStatus(hn.as(alice, "DELETE", kindPath(d.ID), ""), 204, "") // nothing to clear

	// The owner re-file changes the stored kind and never writes an override.
	hn.wantStatus(hn.refile(bob, d.ID, kindAnniversaryID), 200, "")
	hn.wantKinds(kindAnniversaryID, d.ID)
	hn.wantView(bob, d.ID, kindAnniversaryID, "owner")
	if len(hn.store.overrides) != 0 {
		t.Errorf("owner re-file stored overrides: %v", hn.store.overrides)
	}
	hn.wantStatus(hn.as(bob, "DELETE", kindPath(d.ID), ""), 204, "")
}

func TestRefileCreateReportsOwnerMarker(t *testing.T) {
	hn := newHarness(t)
	if d := hn.create(alice, sam); d.KindSource != "owner" {
		t.Errorf("create kind_source = %q", d.KindSource)
	}
}

func TestRefileBeatsNameMatchAndClearReturnsToDefault(t *testing.T) {
	hn := newHarness(t)
	bobPets := hn.mkKind(bob, "Pets", 0)
	d := hn.create(bob, sam)
	hn.setKind(d.ID, bobPets.ID)
	hn.share(bob, d.ID, alice)
	alicePets := hn.mkKind(alice, "Pets", 0)
	hn.wantView(alice, d.ID, alicePets.ID, "default") // name-match

	hn.wantStatus(hn.refile(alice, d.ID, kindAnniversaryID), 200, "")
	hn.wantView(alice, d.ID, kindAnniversaryID, "refiled")

	// The owner renames the kind: the re-file still wins.
	hn.wantStatus(hn.as(bob, "PATCH", fmt.Sprintf("/api/kinds/%d", bobPets.ID), `{"name":"Cats"}`), 200, "")
	hn.wantView(alice, d.ID, kindAnniversaryID, "refiled")

	hn.wantStatus(hn.as(alice, "DELETE", kindPath(d.ID), ""), 204, "")
	hn.wantView(alice, d.ID, kindOtherID, "default") // no name-match any more: Other kinds

	// A re-file into a custom kind and a later match.
	hn.wantStatus(hn.refile(alice, d.ID, alicePets.ID), 200, "")
	hn.wantView(alice, d.ID, alicePets.ID, "refiled")
}

func TestRefileTargetAndBodyCases(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice)
	mine := hn.create(alice, sam)
	foreign := hn.mkKind(bob, "Cats", 0)
	hidden := hn.create(bob, sam) // alice cannot view it
	cases := []struct {
		name, method string
		id           int64
		body         string
		status       int
		code         string
	}{
		{"Other kinds", "PUT", d.ID, `{"kind_id":3}`, 400, "invalid_kind_target"},
		{"Other kinds on an owned date", "PUT", mine.ID, `{"kind_id":3}`, 400, "invalid_kind_target"},
		{"foreign custom", "PUT", d.ID, fmt.Sprintf(`{"kind_id":%d}`, foreign.ID), 404, "kind_not_found"},
		{"missing kind", "PUT", d.ID, `{"kind_id":9999}`, 404, "kind_not_found"},
		{"zero kind", "PUT", d.ID, `{"kind_id":0}`, 404, "kind_not_found"},
		{"missing kind_id", "PUT", d.ID, `{}`, 400, "invalid_kind_target"},
		{"null kind_id", "PUT", d.ID, `{"kind_id":null}`, 400, "invalid_kind_target"},
		{"string kind_id", "PUT", d.ID, `{"kind_id":"1"}`, 400, "invalid_kind_target"},
		{"float kind_id", "PUT", d.ID, `{"kind_id":1.5}`, 400, "invalid_kind_target"},
		{"not an object", "PUT", d.ID, `[1]`, 400, "invalid_kind_target"},
		{"malformed", "PUT", d.ID, `{"kind_id":`, 400, "invalid_kind_target"},
		{"malformed body on a hidden date: body first", "PUT", hidden.ID, `{"kind_id":"x"}`, 400, "invalid_kind_target"},
		{"hidden date, valid body", "PUT", hidden.ID, `{"kind_id":1}`, 404, "not_found"},
		{"missing date", "PUT", 9999, `{"kind_id":1}`, 404, "not_found"},
		{"hidden date delete", "DELETE", hidden.ID, "", 404, "not_found"},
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

func TestRefileTwoRecipientsAreIndependentAndOwnerDeleteKeepsWinner(t *testing.T) {
	hn := newHarness(t)
	bobPets := hn.mkKind(bob, "Pets", 0)
	d := hn.create(bob, sam)
	hn.setKind(d.ID, bobPets.ID)
	hn.share(bob, d.ID, alice)
	hn.share(bob, d.ID, carol)
	hn.mkKind(alice, "Pets", 0)
	hn.mkKind(carol, "x", 0)
	hn.wantStatus(hn.refile(alice, d.ID, kindAnniversaryID), 200, "")
	hn.wantStatus(hn.refile(carol, d.ID, kindBirthdayID), 200, "")
	hn.wantView(alice, d.ID, kindAnniversaryID, "refiled")
	hn.wantView(carol, d.ID, kindBirthdayID, "refiled")
	hn.wantView(bob, d.ID, bobPets.ID, "owner")

	hn.wantStatus(hn.as(bob, "DELETE", fmt.Sprintf("/api/kinds/%d", bobPets.ID), `{"target_kind_id":1}`), 204, "")
	hn.wantView(alice, d.ID, kindAnniversaryID, "refiled")
	hn.wantView(carol, d.ID, kindBirthdayID, "refiled")
	hn.wantView(bob, d.ID, kindBirthdayID, "owner")
}

func TestRefileRecipientLocksUserThenBirthday(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice)
	var log []string
	hn.store.lockLog = &log
	hn.wantStatus(hn.refile(alice, d.ID, kindAnniversaryID), 200, "")
	want := []string{fmt.Sprintf("lock-user:%d", hn.uid(alice)), fmt.Sprintf("lock-shared:%d", d.ID)}
	if !slices.Equal(log, want) {
		t.Errorf("recipient lock order = %v, want %v", log, want)
	}
	log = nil
	hn.wantStatus(hn.refile(bob, d.ID, kindBirthdayID), 200, "")
	want = []string{fmt.Sprintf("lock-user:%d", hn.uid(bob))}
	if !slices.Equal(log, want) {
		t.Errorf("owner lock order = %v, want %v", log, want)
	}
}

func unshareHook() *lockHook {
	return &lockHook{fn: func(tx *fakeStore, id int64) {
		tx.shares = slices.DeleteFunc(tx.shares, func(x fShare) bool { return x.BirthdayID == id })
	}}
}

func TestRefileShareVanishesBetweenCheckAndTx(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice)
	hn.store.onLockShared = unshareHook()
	hn.wantStatus(hn.refile(alice, d.ID, kindAnniversaryID), 404, "not_found")
	if len(hn.store.overrides) != 0 {
		t.Errorf("override stored for an unshared date: %v", hn.store.overrides)
	}
	// The date deleted at the lock: the same answer.
	hn = newHarness(t)
	d = hn.sharedDate(alice)
	hn.store.onLockShared = &lockHook{fn: func(tx *fakeStore, id int64) {
		tx.birthdays = slices.DeleteFunc(tx.birthdays, func(b fBirthday) bool { return b.ID == id })
	}}
	hn.wantStatus(hn.refile(alice, d.ID, kindAnniversaryID), 404, "not_found")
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
	d := hn.sharedDate(alice)
	own := hn.create(alice, sam)
	hn.store.failUpsertOverride = errBoom
	hn.wantStatus(hn.refile(alice, d.ID, kindAnniversaryID), 500, "internal")
	hn.store.failUpsertOverride = &pgconn.PgError{Code: "40P01"} // a deadlock abort is the generic 500
	hn.wantStatus(hn.refile(alice, d.ID, kindAnniversaryID), 500, "internal")
	hn.store.failUpsertOverride = nil
	hn.store.failSetKind = errBoom
	hn.wantStatus(hn.refile(alice, own.ID, kindAnniversaryID), 500, "internal")
	hn.wantKinds(kindBirthdayID, own.ID)
	hn.store.failSetKind = nil
	hn.store.failDeleteOverride = errBoom
	hn.wantStatus(hn.as(alice, "DELETE", kindPath(d.ID), ""), 500, "internal")
	if len(hn.store.overrides) != 0 {
		t.Errorf("failed re-file left overrides: %v", hn.store.overrides)
	}
}

func TestBulkSharedIDsWriteOverrides(t *testing.T) {
	hn := newHarness(t)
	s1, s2 := hn.sharedDate(alice), hn.sharedDate(alice)
	mine := hn.create(alice, sam)
	pets := hn.mkKind(alice, "Pets", 0)
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(pets.ID, mine.ID, s1.ID, s2.ID)), 204, "")
	hn.wantKinds(pets.ID, mine.ID)
	hn.wantKinds(kindBirthdayID, s1.ID, s2.ID) // the owner's stored kind never moves
	hn.wantView(alice, s1.ID, pets.ID, "refiled")
	hn.wantView(alice, s2.ID, pets.ID, "refiled")
	// Shared ids only: SetOwnedBirthdaysKind is not asked to match anything.
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindAnniversaryID, s1.ID)), 204, "")
	hn.wantView(alice, s1.ID, kindAnniversaryID, "refiled")
}

func TestBulkLockOrderUserThenSharedAscending(t *testing.T) {
	hn := newHarness(t)
	s1, s2 := hn.sharedDate(alice), hn.sharedDate(alice)
	mine := hn.create(alice, sam)
	var log []string
	hn.store.lockLog = &log
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindAnniversaryID, s2.ID, mine.ID, s1.ID)), 204, "")
	want := []string{fmt.Sprintf("lock-user:%d", hn.uid(alice)), fmt.Sprintf("lock-shared:%d", s1.ID), fmt.Sprintf("lock-shared:%d", s2.ID)}
	if !slices.Equal(log, want) {
		t.Errorf("bulk lock order = %v, want %v", log, want)
	}
}

func TestBulkBadTargetBeatsGoneSharedID(t *testing.T) {
	hn := newHarness(t)
	s := hn.sharedDate(alice)
	hn.store.onLockShared = unshareHook()
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindOtherID, s.ID)), 400, "invalid_kind_target")
	if hn.store.onLockShared.fired {
		t.Error("a bad target took a lock")
	}
}

func TestBulkInvisibleIDAmongSharedChangesNothing(t *testing.T) {
	hn := newHarness(t)
	s := hn.sharedDate(alice)
	mine := hn.create(alice, sam)
	hidden := hn.create(bob, sam)
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindAnniversaryID, mine.ID, s.ID, hidden.ID)), 404, "not_found")
	hn.wantKinds(kindBirthdayID, mine.ID, s.ID, hidden.ID)
	if len(hn.store.overrides) != 0 {
		t.Errorf("overrides stored: %v", hn.store.overrides)
	}
}

func TestBulkOverrideFailureRollsBackOwnedWrites(t *testing.T) {
	hn := newHarness(t)
	s := hn.sharedDate(alice)
	mine := hn.create(alice, sam)
	hn.store.failUpsertOverride = errBoom
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindAnniversaryID, mine.ID, s.ID)), 500, "internal")
	hn.wantKinds(kindBirthdayID, mine.ID)
}

func TestBulkSharedIDRemovedMidBatchRollsBackOwnedWrites(t *testing.T) {
	hn := newHarness(t)
	s := hn.sharedDate(alice)
	mine := hn.create(alice, sam)
	hn.store.onLockShared = unshareHook()
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindAnniversaryID, mine.ID, s.ID)), 404, "not_found")
	hn.wantKinds(kindBirthdayID, mine.ID)
	if len(hn.store.overrides) != 0 {
		t.Errorf("overrides stored: %v", hn.store.overrides)
	}
	// The date deleted at the lock answers the same.
	hn = newHarness(t)
	s = hn.sharedDate(alice)
	mine = hn.create(alice, sam)
	hn.store.onLockShared = &lockHook{fn: func(tx *fakeStore, id int64) {
		tx.birthdays = slices.DeleteFunc(tx.birthdays, func(b fBirthday) bool { return b.ID == id })
	}}
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindAnniversaryID, mine.ID, s.ID)), 404, "not_found")
	hn.wantKinds(kindBirthdayID, mine.ID)
}

// kindDeleteSetup is alice's custom kind with a re-file of bob's shared date pointing at it, plus a kind rule.
func kindDeleteSetup(hn *harness) (pets kindT, d bday) {
	d = hn.sharedDate(alice)
	pets = hn.mkKind(alice, "Pets", 0)
	hn.wantStatus(hn.refile(alice, d.ID, pets.ID), 200, "")
	hn.store.kindRoutes = append(hn.store.kindRoutes, fKindRoute{UserID: hn.uid(alice), KindID: pets.ID, Ntfy: "own"})
	return pets, d
}

func (hn *harness) wantRouting(overrides, routes int) {
	hn.t.Helper()
	if len(hn.store.overrides) != overrides || len(hn.store.kindRoutes) != routes {
		hn.t.Errorf("overrides %d routes %d, want %d and %d", len(hn.store.overrides), len(hn.store.kindRoutes), overrides, routes)
	}
}

func TestKindDeleteWithTargetRepointsOverrides(t *testing.T) {
	hn := newHarness(t)
	pets, d := kindDeleteSetup(hn)
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/kinds/%d", pets.ID), `{"target_kind_id":2}`), 204, "")
	hn.wantView(alice, d.ID, kindAnniversaryID, "refiled")
	hn.wantRouting(1, 0)
}

func TestKindDeleteWithoutTargetRemovesOverridesAndRules(t *testing.T) {
	hn := newHarness(t)
	pets, d := kindDeleteSetup(hn) // no dates of alice's own use the kind
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/kinds/%d", pets.ID), ``), 204, "")
	hn.wantView(alice, d.ID, kindBirthdayID, "default")
	hn.wantRouting(0, 0)
}

func TestKindDeleteRefusalsLeaveOverridesAndRules(t *testing.T) {
	hn := newHarness(t)
	pets, d := kindDeleteSetup(hn)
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
	hn.wantView(alice, d.ID, pets.ID, "refiled")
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
		pets, d := kindDeleteSetup(hn)
		c.set(hn.store)
		hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/kinds/%d", pets.ID), c.body), 500, "internal")
		hn.wantRouting(1, 1)
		hn.wantView(alice, d.ID, pets.ID, "refiled")
	}
}

func TestUnshareDropsRecipientRouting(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice, carol)
	hn.wantStatus(hn.refile(alice, d.ID, kindAnniversaryID), 200, "")
	hn.wantStatus(hn.refile(carol, d.ID, kindAnniversaryID), 200, "")
	hn.store.dateRoutes = append(hn.store.dateRoutes,
		fDateRoute{UserID: hn.uid(alice), BirthdayID: d.ID, Ntfy: "main"}, fDateRoute{UserID: hn.uid(carol), BirthdayID: d.ID, Ntfy: "main"})

	hn.store.failDeleteRecipientRouting = errBoom
	hn.wantStatus(hn.as(bob, "DELETE", fmt.Sprintf("/api/birthdays/%d/shares", d.ID), `{"email":"`+alice+`"}`), 500, "internal")
	if !hn.store.shared(d.ID, alice) {
		t.Error("a failed cleanup left the share removed")
	}
	hn.store.failDeleteRecipientRouting = nil

	hn.wantStatus(hn.as(bob, "DELETE", fmt.Sprintf("/api/birthdays/%d/shares", d.ID), `{"email":"`+alice+`"}`), 204, "")
	if len(hn.store.overrides) != 1 || hn.store.overrides[0].UserID != hn.uid(carol) {
		t.Errorf("overrides after unshare = %v", hn.store.overrides)
	}
	if len(hn.store.dateRoutes) != 1 || hn.store.dateRoutes[0].UserID != hn.uid(carol) {
		t.Errorf("date routes after unshare = %v", hn.store.dateRoutes)
	}
}

func TestRecipientSelfRemoveDropsRoutingInUserThenDateLockOrder(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice)
	hn.wantStatus(hn.refile(alice, d.ID, kindAnniversaryID), 200, "")
	hn.store.dateRoutes = append(hn.store.dateRoutes, fDateRoute{UserID: hn.uid(alice), BirthdayID: d.ID, Ntfy: "off"})

	hn.store.failDeleteRecipientRouting = errBoom
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/birthdays/%d", d.ID), ""), 500, "internal")
	if !hn.store.shared(d.ID, alice) {
		t.Error("a failed cleanup left the share removed")
	}
	hn.store.failDeleteRecipientRouting = nil

	var log []string
	hn.store.lockLog = &log
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/birthdays/%d", d.ID), ""), 204, "")
	want := []string{fmt.Sprintf("lock-user:%d", hn.uid(alice)), fmt.Sprintf("lock-shared:%d", d.ID)}
	if !slices.Equal(log, want) {
		t.Errorf("self-remove lock order = %v, want %v", log, want)
	}
	hn.wantRouting(0, 0)
	if len(hn.store.dateRoutes) != 0 {
		t.Errorf("date routes after self-remove = %v", hn.store.dateRoutes)
	}
}

func TestRecipientSelfRemoveDateVanishesAtLock(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice)
	var log []string
	hn.store.lockLog = &log
	hn.store.onLockShared = &lockHook{fn: func(tx *fakeStore, id int64) {
		tx.birthdays = slices.DeleteFunc(tx.birthdays, func(b fBirthday) bool { return b.ID == id })
	}}
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/birthdays/%d", d.ID), ""), 204, "")
	if want := []string{fmt.Sprintf("lock-user:%d", hn.uid(alice)), fmt.Sprintf("lock-shared:%d", d.ID)}; !slices.Equal(log, want) {
		t.Errorf("locks = %v, want %v", log, want)
	}
	hn.wantRouting(0, 0)
}
