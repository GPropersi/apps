package app

import (
	"fmt"
	"net/http/httptest"
	"testing"
)

// Date kinds: the viewer-effective kind object on every date response and the optional kind_id on create
// and PUT.

const kindHead = `"name":"Sam","month":11,"day":21`

// withKind is a create / PUT body with a raw kind_id JSON value.
func withKind(raw string) string { return `{` + kindHead + `,"kind_id":` + raw + `}` }

func (hn *harness) putDate(email string, id int64, body string) *httptest.ResponseRecorder {
	hn.t.Helper()
	return hn.as(email, "PUT", fmt.Sprintf("/api/birthdays/%d", id), body)
}

func (hn *harness) listDates(email string) []bday {
	hn.t.Helper()
	rec := hn.as(email, "GET", "/api/birthdays", "")
	hn.wantStatus(rec, 200, "")
	var got struct {
		Birthdays []bday `json:"birthdays"`
	}
	decode(hn.t, rec.Body.String(), &got)
	return got.Birthdays
}

func (hn *harness) dateFor(email string, id int64) bday {
	hn.t.Helper()
	d, code := hn.detail(email, id)
	if code != 200 {
		hn.t.Fatalf("detail status %d", code)
	}
	return d.Birthday
}

// wantKind checks the kind's identity fields (ID, Name, BuiltIn, Tint) only; the gift_ideas/notes flags are
// asserted in kind_toggles_test.go.
func wantKind(t *testing.T, got kindRef, id int64, name string, builtIn bool, tint int) {
	t.Helper()
	if got.ID != id || got.Name != name || got.BuiltIn != builtIn || got.Tint != tint {
		t.Errorf("kind %+v, want id=%d name=%q built_in=%v tint=%d", got, id, name, builtIn, tint)
	}
}

func TestDateCreateWithoutKindIsBirthday(t *testing.T) {
	hn := newHarness(t)
	for _, body := range []string{sam, withKind(`null`)} { // absent and null both mean the default
		b := hn.create(alice, body)
		wantKind(t, b.Kind, kindBirthdayID, "Birthday", true, 0)
		if b.OwnerKindName != "" {
			t.Errorf("owner_kind_name %q for the owner, want empty", b.OwnerKindName)
		}
		if hn.kindOfDate(b.ID) != kindBirthdayID {
			t.Errorf("stored kind %d, want Birthday", hn.kindOfDate(b.ID))
		}
	}
}

func TestDateCreateWithKind(t *testing.T) {
	hn := newHarness(t)
	pets := hn.mkKind(alice, "Pets", 4)
	b := hn.create(alice, withKind(fmt.Sprint(pets.ID)))
	wantKind(t, b.Kind, pets.ID, "Pets", false, 4)
	if hn.kindOfDate(b.ID) != pets.ID {
		t.Errorf("stored kind %d, want %d", hn.kindOfDate(b.ID), pets.ID)
	}
	a := hn.create(alice, withKind(`2`))
	wantKind(t, a.Kind, kindAnniversaryID, "Anniversary", true, 1)
	wantKind(t, hn.dateFor(alice, a.ID).Kind, kindAnniversaryID, "Anniversary", true, 1)
}

func TestDateCreateInvalidKindTargets(t *testing.T) {
	hn := newHarness(t)
	foreign := hn.mkKind(bob, "Theirs", 0)
	for name, raw := range map[string]string{
		"string": `"abc"`, "numeric string": `"2"`, "float": `1.5`, "whole float": `2.0`, "bool": `true`,
		"object": `{}`, "array": `[1]`, "other kinds": `3`, "foreign": fmt.Sprint(foreign.ID), "missing": `9999`,
		"zero": `0`, "negative": `-1`, "overflow": `99999999999999999999`,
	} {
		t.Run(name, func(t *testing.T) {
			hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", withKind(raw)), 400, "invalid_kind_target")
		})
	}
	if n := len(hn.store.birthdays); n != 0 {
		t.Errorf("%d dates inserted by rejected creates, want 0", n)
	}
}

func TestDateCreateBodyErrorsBeatInvalidKindTarget(t *testing.T) {
	hn := newHarness(t)
	hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", `{"name":"","month":11,"day":21,"kind_id":"x"}`), 400, "invalid_name")
	hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", `{"name":"Sam","month":13,"day":21,"kind_id":"x"}`), 400, "invalid_date")
	hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", `{"name":"Sam","month":11,"day":21,"offsets":"x","kind_id":"x"}`), 400, "invalid_offsets")
}

func TestDateCreateCapBeatsInvalidKindTarget(t *testing.T) {
	hn := newHarness(t)
	foreign := hn.mkKind(bob, "Theirs", 0)
	for i := 0; i < maxOwnedBirthdays; i++ {
		hn.create(alice, sam)
	}
	for _, raw := range []string{`3`, fmt.Sprint(foreign.ID), `9999`} {
		hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", withKind(raw)), 409, "too_many_birthdays")
	}
}

func TestDateKindIsTheOwnersAndLeaksNothing(t *testing.T) {
	hn := newHarness(t)
	alicePets := hn.mkKind(alice, "Pets", 3)
	hn.mkKind(bob, "pets", 4) // same name, different case, id and tint
	d := hn.create(alice, withKind(fmt.Sprint(alicePets.ID)))
	ann := hn.create(alice, withKind(`2`))

	// The owner sees the stored kind as their own, with no owner_kind_name.
	owner := hn.dateFor(alice, d.ID)
	wantKind(t, owner.Kind, alicePets.ID, "Pets", false, 3)
	if owner.OwnerKindName != "" || owner.KindSource != "owner" || !owner.IsMine {
		t.Errorf("owner view = %+v", owner)
	}
	wantKind(t, hn.dateFor(alice, ann.ID).Kind, kindAnniversaryID, "Anniversary", true, 1)

	// Anyone else gets nothing: no row, no list entry, no kind of the owner's.
	for _, who := range []string{bob, carol} {
		if _, code := hn.detail(who, d.ID); code != 404 {
			t.Errorf("%s detail = %d, want 404", who, code)
		}
		if got := hn.listDates(who); len(got) != 0 {
			t.Errorf("%s list = %+v, want empty", who, got)
		}
	}
}

func TestDateListAndDetailAgreeOnKind(t *testing.T) {
	hn := newHarness(t)
	alicePets := hn.mkKind(alice, "Pets", 3)
	bobPets := hn.mkKind(bob, "Pets", 4)
	hn.create(alice, withKind(fmt.Sprint(alicePets.ID)))
	hn.create(alice, sam)
	own := hn.create(bob, withKind(fmt.Sprint(bobPets.ID)))
	for _, who := range []string{alice, bob} {
		for _, b := range hn.listDates(who) {
			want := hn.dateFor(who, b.ID)
			if b.Kind != want.Kind || b.OwnerKindName != want.OwnerKindName {
				t.Errorf("%s date %d: list %+v/%q, detail %+v/%q", who, b.ID, b.Kind, b.OwnerKindName, want.Kind, want.OwnerKindName)
			}
		}
	}
	if got := hn.listDates(alice); len(got) != 2 {
		t.Errorf("alice lists %d dates, want her 2", len(got))
	}
	wantKind(t, hn.dateFor(bob, own.ID).Kind, bobPets.ID, "Pets", false, 4)
}

func TestDatePutKind(t *testing.T) {
	hn := newHarness(t)
	pets := hn.mkKind(alice, "Pets", 4)
	b := hn.create(alice, withKind(fmt.Sprint(pets.ID)))
	path := fmt.Sprintf("/api/birthdays/%d", b.ID)

	// No kind_id (and null) leave a custom kind unchanged.
	for _, body := range []string{sam, withKind(`null`)} {
		hn.wantStatus(hn.as(alice, "PUT", path, body), 200, "")
		if hn.kindOfDate(b.ID) != pets.ID {
			t.Fatalf("kind changed to %d without a kind_id", hn.kindOfDate(b.ID))
		}
	}
	wantKind(t, hn.dateFor(alice, b.ID).Kind, pets.ID, "Pets", false, 4)

	// A valid kind_id changes it, and the response carries the new kind.
	rec := hn.as(alice, "PUT", path, withKind(`2`))
	hn.wantStatus(rec, 200, "")
	var out bday
	decode(t, rec.Body.String(), &out)
	wantKind(t, out.Kind, kindAnniversaryID, "Anniversary", true, 1)
	if out.OwnerKindName != "" {
		t.Errorf("owner_kind_name %q on the owner's PUT response, want empty", out.OwnerKindName)
	}
	if hn.kindOfDate(b.ID) != kindAnniversaryID {
		t.Errorf("stored kind %d, want Anniversary", hn.kindOfDate(b.ID))
	}
	hn.wantStatus(hn.as(alice, "PUT", path, withKind(fmt.Sprint(pets.ID))), 200, "")
	if hn.kindOfDate(b.ID) != pets.ID {
		t.Errorf("stored kind %d, want %d", hn.kindOfDate(b.ID), pets.ID)
	}
}

func TestDatePutInvalidKindTargetsChangeNothing(t *testing.T) {
	hn := newHarness(t)
	pets := hn.mkKind(alice, "Pets", 4)
	foreign := hn.mkKind(bob, "Theirs", 0)
	b := hn.create(alice, withKind(fmt.Sprint(pets.ID)))
	for name, raw := range map[string]string{
		"other kinds": `3`, "foreign": fmt.Sprint(foreign.ID), "missing": `9999`, "non-numeric": `"x"`, "float": `1.5`,
	} {
		t.Run(name, func(t *testing.T) {
			body := `{"name":"Renamed","month":1,"day":2,"kind_id":` + raw + `}`
			hn.wantStatus(hn.putDate(alice, b.ID, body), 400, "invalid_kind_target")
			got := hn.dateFor(alice, b.ID)
			if got.Name != "Sam" || hn.kindOfDate(b.ID) != pets.ID {
				t.Errorf("a rejected PUT changed the date: %+v kind %d", got, hn.kindOfDate(b.ID))
			}
		})
	}
}

func TestDatePutOrdering(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.mkKind(bob, "x", 0) // bob must exist as a user, so he is a real stranger
	// A missing date and a date the caller does not own answer before the body is read.
	hn.wantStatus(hn.putDate(alice, 9999, withKind(`"x"`)), 404, "not_found")
	hn.wantStatus(hn.putDate(alice, 9999, withKind(`3`)), 404, "not_found")
	hn.wantStatus(hn.putDate(bob, b.ID, withKind(`3`)), 404, "not_found")
	hn.wantStatus(hn.putDate(bob, b.ID, withKind(`"x"`)), 404, "not_found") // a stranger cannot see it
	// A bad field beats a bad kind_id.
	hn.wantStatus(hn.putDate(alice, b.ID, `{"name":"","month":11,"day":21,"kind_id":"x"}`), 400, "invalid_name")
	hn.wantStatus(hn.putDate(alice, b.ID, `{"name":"Sam","month":2,"day":31,"kind_id":"x"}`), 400, "invalid_date")
	hn.wantStatus(hn.putDate(alice, b.ID, withKind(`"x"`)), 400, "invalid_kind_target")
}

func TestDatePutVanishedDateIs404(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.store.failUpdateGone = true
	hn.wantStatus(hn.putDate(alice, b.ID, withKind(`2`)), 404, "not_found")
	hn.wantStatus(hn.putDate(alice, b.ID, sam), 404, "not_found")
	hn.store.failUpdateGone = false
	if hn.kindOfDate(b.ID) != kindBirthdayID {
		t.Errorf("kind changed on a vanished date")
	}
}
