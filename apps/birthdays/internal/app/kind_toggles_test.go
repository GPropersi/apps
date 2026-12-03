package app

import (
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
)

// Per-person Gift ideas / Notes toggles: the kinds API and the flags on every date's kind object.

func (hn *harness) patchKind(email string, id int64, body string) kindT {
	hn.t.Helper()
	rec := hn.as(email, "PATCH", fmt.Sprintf("/api/kinds/%d", id), body)
	hn.wantStatus(rec, 200, "")
	var k kindT
	decode(hn.t, rec.Body.String(), &k)
	return k
}

func (hn *harness) kindNamed(email, name string) kindT {
	hn.t.Helper()
	for _, k := range hn.kindList(email) {
		if k.Name == name {
			return k
		}
	}
	hn.t.Fatalf("no kind %q for %s", name, email)
	return kindT{}
}

func wantFlags(t *testing.T, what string, got kindRef, gift, notes bool) {
	t.Helper()
	if got.GiftIdeas != gift || got.Notes != notes {
		t.Errorf("%s: flags gift_ideas=%v notes=%v, want %v %v", what, got.GiftIdeas, got.Notes, gift, notes)
	}
}

func TestKindTogglesCreateDefaultsAndExplicit(t *testing.T) {
	hn := newHarness(t)
	k := hn.mkKind(alice, "Pets", 0)
	if k.GiftIdeas || !k.Notes {
		t.Errorf("defaults gift_ideas=%v notes=%v, want false true", k.GiftIdeas, k.Notes)
	}
	rec := hn.as(alice, "POST", "/api/kinds", `{"name":"Hobbies","gift_ideas":true,"notes":null}`)
	hn.wantStatus(rec, 201, "")
	var hobbies kindT
	decode(t, rec.Body.String(), &hobbies)
	if !hobbies.GiftIdeas || !hobbies.Notes {
		t.Errorf("explicit gift_ideas: %+v", hobbies)
	}
	rec = hn.as(alice, "POST", "/api/kinds", `{"name":"Quiet","notes":false}`)
	hn.wantStatus(rec, 201, "")
	var quiet kindT
	decode(t, rec.Body.String(), &quiet)
	if quiet.GiftIdeas || quiet.Notes {
		t.Errorf("notes false: %+v", quiet)
	}
}

func TestKindTogglesCustomPatch(t *testing.T) {
	hn := newHarness(t)
	k := hn.mkKind(alice, "Pets", 3)
	got := hn.patchKind(alice, k.ID, `{"notes":false}`)
	if got.Notes || got.GiftIdeas || got.Name != "Pets" || got.Tint != 3 {
		t.Errorf("notes only: %+v", got)
	}
	got = hn.patchKind(alice, k.ID, `{"gift_ideas":true,"notes":null}`)
	if !got.GiftIdeas || got.Notes {
		t.Errorf("gift only: %+v", got)
	}
	path := fmt.Sprintf("/api/kinds/%d", k.ID)
	hn.wantStatus(hn.as(alice, "PATCH", path, `{"gift_ideas":null}`), 400, "invalid_name")
	for _, body := range []string{`{"gift_ideas":"yes"}`, `{"notes":1}`, `{"name":"X","notes":"no"}`} {
		hn.wantStatus(hn.as(alice, "PATCH", path, body), 400, "invalid_setting")
		hn.wantStatus(hn.as(alice, "POST", "/api/kinds", strings.Replace(body, `{`, `{"name":"Fresh",`, 1)), 400, "invalid_setting")
	}
}

func TestKindTogglesBuiltInPerPerson(t *testing.T) {
	hn := newHarness(t)
	hn.wantStatus(hn.as(bob, "GET", "/api/me", ""), 200, "")
	got := hn.patchKind(alice, kindBirthdayID, `{"gift_ideas":false}`)
	if got.GiftIdeas || !got.Notes || got.ID != kindBirthdayID || !got.BuiltIn {
		t.Errorf("first patch: %+v", got)
	}
	if b := hn.kindNamed(bob, "Birthday"); !b.GiftIdeas || !b.Notes {
		t.Errorf("bob's Birthday changed: %+v", b)
	}
	got = hn.patchKind(alice, kindBirthdayID, `{"notes":false,"foo":1}`)
	if got.GiftIdeas || got.Notes {
		t.Errorf("column-wise merge lost a value: %+v", got)
	}
	if a := hn.kindNamed(alice, "Anniversary"); !a.GiftIdeas || !a.Notes {
		t.Errorf("Anniversary changed: %+v", a)
	}
	got = hn.patchKind(alice, kindBirthdayID, `{"gift_ideas":true,"notes":null}`)
	if !got.GiftIdeas || got.Notes {
		t.Errorf("null leaves the column: %+v", got)
	}
}

func TestKindTogglesBuiltInKeysAreCaseInsensitive(t *testing.T) {
	hn := newHarness(t)
	got := hn.patchKind(alice, kindBirthdayID, `{"Gift_Ideas":false}`)
	if got.GiftIdeas || !got.Notes {
		t.Errorf("mixed-case toggle key not applied: %+v", got)
	}
}

func TestKindTogglesBuiltInClassification(t *testing.T) {
	hn := newHarness(t)
	forbidden := []string{`{"name":"x"}`, `{"tint":2}`, `{"name":"x","gift_ideas":false}`, `{"name":null,"gift_ideas":false}`,
		`{"tint":null,"notes":false}`, `{}`, `{"gift_ideas":null}`, `{"gift_ideas":null,"notes":null}`, `[]`, `null`, `{`, ``,
		`{"name":"x","gift_ideas":"yes"}`, `"str"`, `7`,
		`{"Name":"x"}`, `{"TINT":2,"notes":false}`} // keys match case-insensitively, as encoding/json does
	for _, body := range forbidden {
		hn.wantStatus(hn.as(alice, "PATCH", "/api/kinds/1", body), 403, "builtin_kind_immutable")
	}
	bad := []string{`{"gift_ideas":"yes"}`, `{"notes":1}`, `{"gift_ideas":false,"notes":"yes"}`, `{"gift_ideas":"yes","notes":null}`,
		`{"gift_ideas":null,"notes":[]}`}
	for _, body := range bad {
		hn.wantStatus(hn.as(alice, "PATCH", "/api/kinds/2", body), 400, "invalid_setting")
	}
	if n := len(hn.store.kindSettings); n != 0 {
		t.Fatalf("rejected bodies stored %d kind_settings rows", n)
	}
	huge := `{"gift_ideas":false,"pad":"` + strings.Repeat("a", 5000) + `"}`
	chunked := func(id, body string) *httptest.ResponseRecorder { // no known length: the handler's own read hits the cap
		return hn.do(req{method: "PATCH", path: "/api/kinds/" + id, body: body, json: true, chunked: true,
			header: map[string]string{"X-Test-Email": alice}})
	}
	hn.wantStatus(hn.as(alice, "PATCH", "/api/kinds/1", huge), 413, "too_large") // refused by the guard
	hn.wantStatus(chunked("1", huge), 413, "too_large")                          // refused by the handler
	hn.wantStatus(chunked("2", huge), 413, "too_large")
	hn.wantStatus(chunked("3", huge), 403, "builtin_kind_immutable") // Other kinds is refused before the body is read
	for _, body := range []string{`{"gift_ideas":false}`, ``, `{"name":"x"}`} {
		hn.wantStatus(hn.as(alice, "PATCH", "/api/kinds/3", body), 403, "builtin_kind_immutable")
	}
	if n := len(hn.store.kindSettings); n != 0 {
		t.Fatalf("rejected bodies stored %d kind_settings rows", n)
	}
	hn.wantStatus(hn.as(alice, "PATCH", "/api/kinds/1", `{"gift_ideas":false,"foo":1}`), 200, "")
	if n := len(hn.store.kindSettings); n != 1 {
		t.Fatalf("kind_settings rows %d, want 1", n)
	}
}

func TestKindTogglesFlagsOnEveryDateResponse(t *testing.T) {
	hn := newHarness(t)
	hn.patchKind(alice, kindBirthdayID, `{"gift_ideas":false}`)

	d := hn.create(alice, sam) // Birthday by default
	wantFlags(t, "create", d.Kind, false, true)
	wantFlags(t, "detail", hn.view(alice, d.ID).Kind, false, true)
	wantFlags(t, "list", hn.listDates(alice)[0].Kind, false, true)

	var put bday
	rec := hn.putDate(alice, d.ID, `{"name":"Sam","month":11,"day":21}`)
	hn.wantStatus(rec, 200, "")
	decode(t, rec.Body.String(), &put)
	wantFlags(t, "PUT without kind", put.Kind, false, true)

	rec = hn.putDate(alice, d.ID, withKind(fmt.Sprint(kindAnniversaryID)))
	hn.wantStatus(rec, 200, "")
	decode(t, rec.Body.String(), &put)
	wantFlags(t, "PUT with Anniversary", put.Kind, true, true)
	rec = hn.putDate(alice, d.ID, withKind(fmt.Sprint(kindBirthdayID)))
	hn.wantStatus(rec, 200, "")
	decode(t, rec.Body.String(), &put)
	wantFlags(t, "PUT with Birthday", put.Kind, false, true)

	var refiled struct {
		Birthday bday `json:"birthday"`
	}
	rec = hn.refile(alice, d.ID, kindAnniversaryID)
	hn.wantStatus(rec, 200, "")
	decode(t, rec.Body.String(), &refiled)
	wantFlags(t, "re-file", refiled.Birthday.Kind, true, true)

	if a := hn.kindNamed(alice, "Anniversary"); !a.GiftIdeas || !a.Notes {
		t.Errorf("Anniversary changed by a Birthday toggle: %+v", a)
	}
	custom := hn.mkKind(alice, "Pets", 0)
	c := hn.create(alice, withKind(fmt.Sprint(custom.ID)))
	wantFlags(t, "create as custom", c.Kind, false, true)
	hn.patchKind(alice, custom.ID, `{"gift_ideas":true,"notes":false}`)
	wantFlags(t, "custom after patch", hn.view(alice, c.ID).Kind, true, false)
}

func TestKindTogglesFollowTheViewerEffectiveKind(t *testing.T) {
	hn := newHarness(t)
	bobPets := hn.mkKind(bob, "Pets", 0) // bob's Pets: gift off, notes on
	hn.patchKind(bob, bobPets.ID, `{"gift_ideas":true,"notes":true}`)
	d := hn.create(bob, sam)
	hn.setKind(d.ID, bobPets.ID)
	hn.share(bob, d.ID, alice)
	hn.wantStatus(hn.as(alice, "GET", "/api/me", ""), 200, "")

	wantFlags(t, "owner", hn.view(bob, d.ID).Kind, true, true)
	wantFlags(t, "recipient, no match: Other kinds", hn.view(alice, d.ID).Kind, true, true)

	hn.mkKind(alice, "Pets", 0) // gift off, notes on
	wantFlags(t, "recipient name-match", hn.view(alice, d.ID).Kind, false, true)
	wantFlags(t, "recipient name-match in the list", hn.listDates(alice)[0].Kind, false, true)
	wantFlags(t, "owner unaffected by the recipient's kind", hn.view(bob, d.ID).Kind, true, true)

	hn.patchKind(alice, kindAnniversaryID, `{"gift_ideas":false,"notes":false}`)
	hn.wantStatus(hn.refile(alice, d.ID, kindAnniversaryID), 200, "")
	wantFlags(t, "re-file beats the name-match", hn.view(alice, d.ID).Kind, false, false)
	wantFlags(t, "owner unaffected by the recipient's built-in toggles", hn.view(bob, d.ID).Kind, true, true)

	hn.wantStatus(hn.as(alice, "DELETE", kindPath(d.ID), ""), 204, "")
	wantFlags(t, "cleared re-file returns to the name-match", hn.view(alice, d.ID).Kind, false, true)

	// A built-in stored kind: each viewer reads it through their own settings.
	b := hn.create(bob, sam)
	hn.share(bob, b.ID, alice)
	hn.patchKind(alice, kindBirthdayID, `{"notes":false}`)
	wantFlags(t, "recipient of a Birthday date", hn.view(alice, b.ID).Kind, true, false)
	wantFlags(t, "owner of the same date", hn.view(bob, b.ID).Kind, true, true)
}
