package app

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

const bulkPath = "/api/birthdays/kind"

func idsJSON(ids ...int64) string {
	parts := make([]string, 0, len(ids))
	for _, id := range ids {
		parts = append(parts, fmt.Sprint(id))
	}
	return "[" + strings.Join(parts, ",") + "]"
}

// bulkBody builds {"ids":[...],"kind_id":k}.
func bulkBody(kind int64, ids ...int64) string {
	return fmt.Sprintf(`{"ids":%s,"kind_id":%d}`, idsJSON(ids...), kind)
}

func (hn *harness) wantKinds(want int64, ids ...int64) {
	hn.t.Helper()
	for _, id := range ids {
		if got := hn.kindOfDate(id); got != want {
			hn.t.Errorf("date %d kind %d, want %d", id, got, want)
		}
	}
}

func TestBulkKindHappyPathMovesAll(t *testing.T) {
	hn := newHarness(t)
	pets := hn.mkKind(alice, "Pets", 0)
	d1, d2, d3 := hn.create(alice, sam), hn.create(alice, sam), hn.create(alice, sam)
	hn.setKind(d2.ID, 2)
	hn.setKind(d3.ID, pets.ID)
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(pets.ID, d1.ID, d2.ID, d3.ID)), 204, "")
	hn.wantKinds(pets.ID, d1.ID, d2.ID, d3.ID)
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindAnniversaryID, d1.ID, d2.ID)), 204, "")
	hn.wantKinds(kindAnniversaryID, d1.ID, d2.ID)
	hn.wantKinds(pets.ID, d3.ID)
}

func TestBulkKindNoOpToCurrentKindAndDuplicateIDs(t *testing.T) {
	hn := newHarness(t)
	d1, d2 := hn.create(alice, sam), hn.create(alice, sam)
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindBirthdayID, d1.ID)), 204, "") // already a Birthday
	hn.wantKinds(kindBirthdayID, d1.ID)
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindAnniversaryID, d1.ID, d1.ID, d2.ID, d1.ID)), 204, "")
	hn.wantKinds(kindAnniversaryID, d1.ID, d2.ID)
}

func TestBulkKindRefusalsChangeNothing(t *testing.T) {
	hn := newHarness(t)
	mine := hn.create(alice, sam)
	theirs := hn.create(bob, sam) // alice does not own it
	cases := []struct {
		name   string
		ids    []int64
		status int
		code   string
	}{
		{"foreign id", []int64{mine.ID, theirs.ID}, 404, "not_found"},
		{"missing id", []int64{mine.ID, 9999}, 404, "not_found"},
		{"zero id", []int64{mine.ID, 0}, 404, "not_found"},
		{"negative id", []int64{mine.ID, -5}, 404, "not_found"},
		{"zero and foreign: 404 wins", []int64{0, theirs.ID}, 404, "not_found"},
	}
	for _, c := range cases {
		hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindAnniversaryID, c.ids...)), c.status, c.code)
		hn.wantKinds(kindBirthdayID, mine.ID, theirs.ID)
	}
	if len(hn.store.overrides) != 0 {
		t.Errorf("a refused bulk stored %d overrides", len(hn.store.overrides))
	}
}

func TestBulkKindBodyShapeAndOrder(t *testing.T) {
	hn := newHarness(t)
	mine := hn.create(alice, sam)
	theirs := hn.create(bob, sam)
	foreign := hn.mkKind(bob, "Cats", 0)
	many := make([]int64, maxBulkIDs+1)
	for i := range many {
		many[i] = 1000000000 + int64(i) // 10 digits: the 501-id body is over 4 KiB, so 400 (not 413) proves the 16 KiB cap
	}
	if n := len(bulkBody(kindAnniversaryID, many...)); n <= 4096 || n >= 16384 {
		t.Fatalf("501-id body is %d bytes, need 4096 < len < 16384", n)
	}
	cases := []struct {
		name, body, code string
		status           int
	}{
		{"malformed json", `{"ids":[1`, "empty", 400},
		{"not an object", `[1,2]`, "empty", 400},
		{"string element", `{"ids":["1"],"kind_id":1}`, "empty", 400},
		{"float element", `{"ids":[1.5],"kind_id":1}`, "empty", 400},
		{"exponent element", `{"ids":[1e2],"kind_id":1}`, "empty", 400},
		{"null element", `{"ids":[null],"kind_id":1}`, "empty", 400},
		{"non-array ids", `{"ids":5,"kind_id":1}`, "empty", 400},
		{"null ids", `{"ids":null,"kind_id":1}`, "empty", 400},
		{"missing ids", `{"kind_id":1}`, "empty", 400},
		{"empty ids", `{"ids":[],"kind_id":1}`, "empty", 400},
		{"string kind_id with valid ids", fmt.Sprintf(`{"ids":[%d],"kind_id":"1"}`, mine.ID), "invalid_kind_target", 400},
		{"string kind_id with malformed ids", `{"ids":"x","kind_id":"1"}`, "empty", 400},
		{"missing kind_id", fmt.Sprintf(`{"ids":[%d]}`, mine.ID), "invalid_kind_target", 400},
		{"null kind_id", fmt.Sprintf(`{"ids":[%d],"kind_id":null}`, mine.ID), "invalid_kind_target", 400},
		{"float kind_id", fmt.Sprintf(`{"ids":[%d],"kind_id":1.0}`, mine.ID), "invalid_kind_target", 400},
		{"bad kind_id beats a zero id", `{"ids":[0],"kind_id":"x"}`, "invalid_kind_target", 400},
		{"bad kind_id beats a not-visible id", fmt.Sprintf(`{"ids":[%d],"kind_id":"x"}`, theirs.ID), "invalid_kind_target", 400},
		{"501 ids", bulkBody(kindAnniversaryID, many...), "too_many_ids", 400},
		{"501 ids with a bad kind_id", fmt.Sprintf(`{"ids":%s,"kind_id":"x"}`, idsJSON(many...)), "too_many_ids", 400},
		{"target Other kinds", bulkBody(kindOtherID, mine.ID), "invalid_kind_target", 400},
		{"target missing", bulkBody(9999, mine.ID), "invalid_kind_target", 400},
		{"target zero", bulkBody(0, mine.ID), "invalid_kind_target", 400},
		{"target negative", bulkBody(-1, mine.ID), "invalid_kind_target", 400},
		{"target Other kinds beats a not-visible id", bulkBody(kindOtherID, theirs.ID), "invalid_kind_target", 400},
		{"foreign target", bulkBody(foreign.ID, mine.ID), "invalid_kind_target", 400},
		{"foreign target beats a not-visible id", bulkBody(foreign.ID, theirs.ID), "invalid_kind_target", 400},
	}
	for _, c := range cases {
		rec := hn.as(alice, "POST", bulkPath, c.body)
		if rec.Code != c.status || strings.TrimSpace(rec.Body.String()) != `{"error":"`+c.code+`"}` {
			t.Errorf("%s: %d %s, want %d %s", c.name, rec.Code, rec.Body.String(), c.status, c.code)
		}
	}
	hn.wantKinds(kindBirthdayID, mine.ID, theirs.ID)
}

func TestBulkKindTargetOtherAndForeignWithOwnedID(t *testing.T) {
	hn := newHarness(t)
	own := hn.create(alice, sam)
	foreign := hn.mkKind(bob, "Cats", 0)
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindOtherID, own.ID)), 400, "invalid_kind_target")
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(foreign.ID, own.ID)), 400, "invalid_kind_target")
	hn.wantKinds(kindBirthdayID, own.ID)
}

func TestBulkKindExactly500Passes(t *testing.T) {
	hn := newHarness(t)
	first := hn.create(alice, sam)
	b, _ := hn.store.birthdayByID(first.ID)
	owner := b.OwnerID
	ids := []int64{first.ID}
	for i := 1; i < maxBulkIDs; i++ {
		id := int64(100000 + i)
		hn.store.birthdays = append(hn.store.birthdays, fBirthday{ID: id, OwnerID: owner, Name: "x", Month: 1, Day: 1, KindID: kindBirthdayID})
		ids = append(ids, id)
	}
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindAnniversaryID, ids...)), 204, "")
	hn.wantKinds(kindAnniversaryID, ids...)
}

func TestBulkKindBodyCapIs16KiBForThisRouteOnly(t *testing.T) {
	hn := newHarness(t)
	// 500 realistic bigserial ids (10 digits): over 4 KiB, under 16 KiB, so the route answers (404: none exist) not 413.
	ids := make([]int64, maxBulkIDs)
	for i := range ids {
		ids[i] = 1000000000 + int64(i)
	}
	body := bulkBody(kindAnniversaryID, ids...)
	if len(body) <= 4096 || len(body) >= 16384 {
		t.Fatalf("body is %d bytes, the contrast needs 4096 < len < 16384", len(body))
	}
	hn.wantStatus(hn.as(alice, "POST", bulkPath, body), 404, "not_found")
	hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", body), 413, "too_large")

	// Boundary: a valid body padded over 4 KiB is accepted, over 16 KiB is 413.
	d := hn.create(alice, sam)
	pad := func(n int) string {
		return fmt.Sprintf(`{"ids":[%d],"kind_id":2,"x":"%s"}`, d.ID, strings.Repeat("p", n))
	}
	hn.wantStatus(hn.as(alice, "POST", bulkPath, pad(5000)), 204, "")
	hn.wantKinds(kindAnniversaryID, d.ID)
	hn.wantStatus(hn.as(alice, "POST", bulkPath, pad(16384)), 413, "too_large")
}

func TestBulkKindDateDeletedBetweenClassifyAndUpdateRollsBack(t *testing.T) {
	hn := newHarness(t)
	d1, d2 := hn.create(alice, sam), hn.create(alice, sam)
	hn.store.failSetKindShort = true
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindAnniversaryID, d1.ID, d2.ID)), 404, "not_found")
	hn.wantKinds(kindBirthdayID, d1.ID, d2.ID)
}

// A date deleted after the unlocked pre-check, seen only when the bulk transaction re-classifies under LockUser:
// 404 not_found, no kind changed, and the transaction took LockUser and nothing else.
func TestBulkKindDateVanishesUnderLockUserAnswers404AndLocksUserOnly(t *testing.T) {
	hn := newHarness(t)
	d1, d2 := hn.create(alice, sam), hn.create(alice, sam)
	var log []string
	hn.store.lockLog = &log
	hn.store.onLockUser = &lockHook{fn: func(tx *fakeStore, _ int64) {
		tx.birthdays = slices.DeleteFunc(tx.birthdays, func(b fBirthday) bool { return b.ID == d2.ID })
	}}
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindAnniversaryID, d1.ID, d2.ID)), 404, "not_found")
	if !hn.store.onLockUser.fired {
		t.Fatal("the LockUser hook did not fire")
	}
	hn.store.lockLog = nil
	hn.wantKinds(kindBirthdayID, d1.ID)
	want := []string{fmt.Sprintf("lock-user:%d", hn.uid(alice))}
	if !slices.Equal(log, want) {
		t.Errorf("bulk lock order = %v, want %v", log, want)
	}
}

func TestBulkKindFailureMidUpdateRollsBack(t *testing.T) {
	hn := newHarness(t)
	d1, d2 := hn.create(alice, sam), hn.create(alice, sam)
	hn.store.failSetKind = errBoom
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(kindAnniversaryID, d1.ID, d2.ID)), 500, "internal")
	hn.wantKinds(kindBirthdayID, d1.ID, d2.ID)
}

func TestBulkKindToOwnCustomKind(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(alice, sam)
	theirs := hn.mkKind(bob, "Cats", 0)
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(theirs.ID, d.ID)), 400, "invalid_kind_target")
	mine := hn.mkKind(alice, "Cats", 0)
	hn.wantStatus(hn.as(alice, "POST", bulkPath, bulkBody(mine.ID, d.ID)), 204, "")
	hn.wantKinds(mine.ID, d.ID)
}
