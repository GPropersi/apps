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

// wantKind checks the kind's identity only; it deliberately ignores the gift_ideas/notes flags, which
// kind_toggles_test.go asserts through wantFlags.
func wantKind(t *testing.T, got kindRef, id int64, name string, builtIn bool, tint int) {
	t.Helper()
	want := kindRef{ID: id, Name: name, BuiltIn: builtIn, Tint: tint, GiftIdeas: got.GiftIdeas, Notes: got.Notes} // flags: see kind_toggles_test.go
	if got != want {
		t.Errorf("kind %+v, want %+v", got, want)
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

func TestDateKindIsViewerEffectiveAndLeaksNothing(t *testing.T) {
	hn := newHarness(t)
	alicePets := hn.mkKind(alice, "Pets", 3)
	bobPets := hn.mkKind(bob, "pets", 4) // same name, different case, id and tint
	hn.mkKind(bob, "Other", 5)
	d := hn.create(alice, withKind(fmt.Sprint(alicePets.ID)))
	ann := hn.create(alice, withKind(`2`))
	for _, id := range []int64{d.ID, ann.ID} {
		hn.share(alice, id, bob)
		hn.share(alice, id, carol)
	}
	hn.mkKind(carol, "Elsewhere", 1)

	// The owner sees the stored kind, with no owner_kind_name.
	owner := hn.dateFor(alice, d.ID)
	wantKind(t, owner.Kind, alicePets.ID, "Pets", false, 3)
	if owner.OwnerKindName != "" {
		t.Errorf("owner_kind_name %q for the owner", owner.OwnerKindName)
	}

	// A recipient with a same-named custom kind (case-insensitive) sees their own, never the owner's id or tint.
	rec := hn.dateFor(bob, d.ID)
	wantKind(t, rec.Kind, bobPets.ID, "pets", false, 4)
	if rec.Kind.ID == alicePets.ID || rec.Kind.Tint == alicePets.Tint {
		t.Errorf("recipient kind leaks the owner's: %+v", rec.Kind)
	}
	if rec.OwnerKindName != "Pets" {
		t.Errorf("owner_kind_name %q, want Pets", rec.OwnerKindName)
	}

	// No match: Other kinds with its own built-in tint; owner_kind_name is the only owner-derived field.
	none := hn.dateFor(carol, d.ID)
	wantKind(t, none.Kind, kindOtherID, "Other kinds", true, 2)
	if none.OwnerKindName != "Pets" {
		t.Errorf("owner_kind_name %q, want Pets", none.OwnerKindName)
	}

	// A built-in kind is itself for everyone.
	for _, who := range []string{bob, carol} {
		wantKind(t, hn.dateFor(who, ann.ID).Kind, kindAnniversaryID, "Anniversary", true, 1)
	}

	// Renaming the owner's kind changes the recipient's result by name match.
	hn.wantStatus(hn.as(alice, "PATCH", fmt.Sprintf("/api/kinds/%d", alicePets.ID), `{"name":"Cats"}`), 200, "")
	got := hn.dateFor(bob, d.ID)
	wantKind(t, got.Kind, kindOtherID, "Other kinds", true, 2)
	if got.OwnerKindName != "Cats" {
		t.Errorf("owner_kind_name %q after the rename, want Cats", got.OwnerKindName)
	}
	hn.wantStatus(hn.as(bob, "PATCH", fmt.Sprintf("/api/kinds/%d", bobPets.ID), `{"name":"CATS"}`), 200, "")
	wantKind(t, hn.dateFor(bob, d.ID).Kind, bobPets.ID, "CATS", false, 4)
}

func TestDateListAndDetailAgreeOnKind(t *testing.T) {
	hn := newHarness(t)
	alicePets := hn.mkKind(alice, "Pets", 3)
	bobPets := hn.mkKind(bob, "Pets", 4)
	custom := hn.create(alice, withKind(fmt.Sprint(alicePets.ID)))
	plain := hn.create(alice, sam)
	hn.share(alice, custom.ID, bob)
	hn.share(alice, plain.ID, bob)
	hn.share(alice, custom.ID, carol)
	own := hn.create(bob, withKind(fmt.Sprint(bobPets.ID)))
	for _, who := range []string{alice, bob, carol} {
		for _, b := range hn.listDates(who) {
			want := hn.dateFor(who, b.ID)
			if b.Kind != want.Kind || b.OwnerKindName != want.OwnerKindName {
				t.Errorf("%s date %d: list %+v/%q, detail %+v/%q", who, b.ID, b.Kind, b.OwnerKindName, want.Kind, want.OwnerKindName)
			}
		}
	}
	wantKind(t, hn.dateFor(bob, own.ID).Kind, bobPets.ID, "Pets", false, 4)
	wantKind(t, hn.dateFor(bob, custom.ID).Kind, bobPets.ID, "Pets", false, 4)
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
	hn.share(alice, b.ID, bob)
	hn.wantStatus(hn.putDate(bob, b.ID, withKind(`"x"`)), 403, "not_owner")
	hn.wantStatus(hn.putDate(bob, b.ID, withKind(`3`)), 403, "not_owner")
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
