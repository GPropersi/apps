package app

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

type kindT struct {
	ID        int64  `json:"id"`
	Name      string `json:"name"`
	BuiltIn   bool   `json:"built_in"`
	Tint      int    `json:"tint"`
	GiftIdeas bool   `json:"gift_ideas"`
	Notes     bool   `json:"notes"`
	DateCount int64  `json:"date_count"`
}

func (hn *harness) kindList(email string) []kindT {
	hn.t.Helper()
	rec := hn.as(email, "GET", "/api/kinds", "")
	hn.wantStatus(rec, 200, "")
	var got struct {
		Kinds []kindT `json:"kinds"`
	}
	decode(hn.t, rec.Body.String(), &got)
	return got.Kinds
}

func kindNames(ks []kindT) []string {
	out := []string{}
	for _, k := range ks {
		out = append(out, k.Name)
	}
	return out
}

func (hn *harness) mkKind(email, name string, tint int) kindT {
	hn.t.Helper()
	rec := hn.as(email, "POST", "/api/kinds", fmt.Sprintf(`{"name":%q,"tint":%d}`, name, tint))
	hn.wantStatus(rec, 201, "")
	var k kindT
	decode(hn.t, rec.Body.String(), &k)
	return k
}

// setKind points an existing date at a kind, bypassing the date-update API.
func (hn *harness) setKind(birthdayID, kindID int64) {
	hn.t.Helper()
	for i, b := range hn.store.birthdays {
		if b.ID == birthdayID {
			hn.store.birthdays[i].KindID = kindID
			return
		}
	}
	hn.t.Fatalf("no birthday %d", birthdayID)
}

func (hn *harness) kindOfDate(birthdayID int64) int64 {
	hn.t.Helper()
	b, ok := hn.store.birthdayByID(birthdayID)
	if !ok {
		hn.t.Fatalf("no birthday %d", birthdayID)
	}
	return kindOf(b)
}

func TestKindsListShowsVisibleBuiltInsThenCustomsByLowerName(t *testing.T) {
	hn := newHarness(t)
	hn.mkKind(alice, "zebra", 0)
	hn.mkKind(alice, "Apple", 0)
	hn.mkKind(alice, "banana", 0)
	hn.mkKind(bob, "Bobs only", 0)
	got := hn.kindList(alice)
	want := []string{"Birthday", "Anniversary", "Apple", "banana", "zebra"}
	if !slices.Equal(kindNames(got), want) {
		t.Fatalf("kinds %v, want %v", kindNames(got), want)
	}
	if !got[0].BuiltIn || !got[1].BuiltIn || got[2].BuiltIn {
		t.Errorf("built_in flags wrong: %+v", got)
	}
	if got[0].ID != 1 || got[1].ID != 2 {
		t.Errorf("built-in ids %d %d, want 1 2", got[0].ID, got[1].ID)
	}
}

func TestKindsListDateCountIsTheCallersOwnDatesOnly(t *testing.T) {
	hn := newHarness(t)
	a1 := hn.create(alice, sam)
	a2 := hn.create(alice, sam)
	b1 := hn.create(bob, sam)
	custom := hn.mkKind(alice, "Pets", 3)
	hn.setKind(a1.ID, custom.ID)
	hn.setKind(a2.ID, kindAnniversaryID)
	hn.setKind(b1.ID, kindAnniversaryID)
	counts := map[string]int64{}
	for _, k := range hn.kindList(alice) {
		counts[k.Name] = k.DateCount
	}
	if counts["Birthday"] != 0 || counts["Anniversary"] != 1 || counts["Pets"] != 1 {
		t.Errorf("alice counts %v", counts)
	}
	for _, k := range hn.kindList(bob) {
		if k.Name == "Anniversary" && k.DateCount != 1 {
			t.Errorf("bob Anniversary count %d, want 1", k.DateCount)
		}
		if k.Name == "Birthday" && k.DateCount != 0 {
			t.Errorf("bob Birthday count %d, want 0", k.DateCount)
		}
	}
}

func TestKindsCreate(t *testing.T) {
	hn := newHarness(t)
	rec := hn.as(alice, "POST", "/api/kinds", `{"name":"  Pets  ","tint":4}`)
	hn.wantStatus(rec, 201, "")
	var k kindT
	decode(t, rec.Body.String(), &k)
	if k.ID != 4 || k.Name != "Pets" || k.Tint != 4 || k.BuiltIn || k.DateCount != 0 {
		t.Errorf("created %+v", k)
	}
	for _, body := range []string{`{"name":"NoTint"}`, `{"name":"NullTint","tint":null}`} {
		rec := hn.as(alice, "POST", "/api/kinds", body)
		hn.wantStatus(rec, 201, "")
		decode(t, rec.Body.String(), &k)
		if k.Tint != 0 {
			t.Errorf("%s: tint %d, want default 0", body, k.Tint)
		}
	}
}

func TestKindsCreateNameLengthBoundary(t *testing.T) {
	hn := newHarness(t)
	hn.wantStatus(hn.as(alice, "POST", "/api/kinds", `{"name":"`+strings.Repeat("a", 50)+`"}`), 201, "")
	hn.wantStatus(hn.as(alice, "POST", "/api/kinds", `{"name":"`+strings.Repeat("é", 50)+`"}`), 201, "") // 50 runes, 100 bytes
}

func TestKindsStoreFailuresAre500AndChangeNothing(t *testing.T) {
	hn := newHarness(t)
	k := hn.mkKind(alice, "Pets", 3)
	before := hn.kindList(alice)

	hn.store.failListKinds = errBoom
	hn.wantStatus(hn.as(alice, "GET", "/api/kinds", ""), 500, "internal")
	hn.store.failListKinds = nil

	hn.store.failInsertKind = errBoom
	hn.wantStatus(hn.as(alice, "POST", "/api/kinds", `{"name":"New"}`), 500, "internal")
	hn.store.failInsertKind = nil

	hn.store.failUpdateKind = errBoom
	hn.wantStatus(hn.as(alice, "PATCH", fmt.Sprintf("/api/kinds/%d", k.ID), `{"name":"Renamed","tint":1}`), 500, "internal")
	hn.store.failUpdateKind = nil

	if after := hn.kindList(alice); !slices.Equal(kindNames(after), kindNames(before)) || after[2].Tint != 3 {
		t.Errorf("kinds changed by failed writes: %+v, was %+v", after, before)
	}
}

func TestKindsCreateDuplicateNames(t *testing.T) {
	hn := newHarness(t)
	hn.mkKind(alice, "Pets", 0)
	for _, name := range []string{"pets", "PETS", " Pets ", "birthday", "ANNIVERSARY", "Other kinds", "other KINDS"} {
		rec := hn.as(alice, "POST", "/api/kinds", fmt.Sprintf(`{"name":%q}`, name))
		hn.wantStatus(rec, 409, "duplicate_kind")
	}
	hn.wantStatus(hn.as(bob, "POST", "/api/kinds", `{"name":"Pets"}`), 201, "") // another person's custom does not clash
}

func TestKindsCreateLimit(t *testing.T) {
	hn := newHarness(t)
	for i := 0; i < maxCustomKinds; i++ {
		hn.mkKind(alice, fmt.Sprintf("k%d", i), 0)
	}
	hn.wantStatus(hn.as(alice, "POST", "/api/kinds", `{"name":"one more"}`), 409, "too_many_kinds")
	// The cap is checked before the name clash.
	hn.wantStatus(hn.as(alice, "POST", "/api/kinds", `{"name":"k0"}`), 409, "too_many_kinds")
	hn.wantStatus(hn.as(alice, "POST", "/api/kinds", `{"name":"Birthday"}`), 409, "too_many_kinds")
	hn.wantStatus(hn.as(bob, "POST", "/api/kinds", `{"name":"mine"}`), 201, "") // built-ins never count, others have their own cap
	if n := len(hn.kindList(alice)); n != maxCustomKinds+2 {
		t.Errorf("alice sees %d kinds, want %d", n, maxCustomKinds+2)
	}
}

// bodyCases are the validation outcomes shared by POST and PATCH (the name is always present and valid-or-not here, so
// the cases hold for both).
var bodyCases = []struct {
	name, body, code string
}{
	{"empty name", `{"name":""}`, "invalid_name"},
	{"blank name", `{"name":"   "}`, "invalid_name"},
	{"51 runes", `{"name":"` + strings.Repeat("a", 51) + `"}`, "invalid_name"},
	{"NUL", `{"name":"a\u0000b"}`, "invalid_name"},
	{"bad tint high", `{"name":"ok","tint":6}`, "invalid_setting"},
	{"bad tint low", `{"name":"ok","tint":-1}`, "invalid_setting"},
	{"tint overflow", `{"name":"ok","tint":99999999999999999999}`, "invalid_setting"},
	{"name wrong type", `{"name":5}`, "invalid_name"},
	{"tint wrong type", `{"name":"ok","tint":"x"}`, "invalid_setting"},
	{"tint float", `{"name":"ok","tint":1.5}`, "invalid_setting"},
	{"bare tint wrong type", `{"tint":"x"}`, "invalid_setting"},
	{"bare tint float", `{"tint":1.5}`, "invalid_setting"},
	{"malformed", `{"name":`, "invalid_name"},
	{"empty body", ``, "invalid_name"},
	{"both type errors name first", `{"name":5,"tint":"x"}`, "invalid_name"},
	{"both type errors tint first", `{"tint":"x","name":5}`, "invalid_setting"},
	{"name value error, tint type error", `{"name":"","tint":"x"}`, "invalid_setting"},
	{"both value errors", `{"name":"","tint":9}`, "invalid_name"},
}

func TestKindsBodyValidationPostAndPatch(t *testing.T) {
	for _, c := range bodyCases {
		t.Run("POST "+c.name, func(t *testing.T) {
			hn := newHarness(t)
			hn.wantStatus(hn.as(alice, "POST", "/api/kinds", c.body), 400, c.code)
		})
		t.Run("PATCH "+c.name, func(t *testing.T) {
			hn := newHarness(t)
			k := hn.mkKind(alice, "Pets", 3)
			hn.wantStatus(hn.as(alice, "PATCH", fmt.Sprintf("/api/kinds/%d", k.ID), c.body), 400, c.code)
			if got := hn.kindList(alice)[2]; got.Name != "Pets" || got.Tint != 3 {
				t.Errorf("kind changed by a rejected body: %+v", got)
			}
		})
	}
}

func TestKindsCreateNeedsAName(t *testing.T) {
	hn := newHarness(t)
	for _, body := range []string{`{}`, `{"name":null}`, `{"tint":2}`, `{"tint":9}`, `null`} {
		hn.wantStatus(hn.as(alice, "POST", "/api/kinds", body), 400, "invalid_name")
	}
}

func TestKindsPatch(t *testing.T) {
	hn := newHarness(t)
	k := hn.mkKind(alice, "Pets", 3)
	d := hn.create(alice, sam)
	hn.setKind(d.ID, k.ID)
	path := fmt.Sprintf("/api/kinds/%d", k.ID)

	patch := func(body string) kindT {
		t.Helper()
		rec := hn.as(alice, "PATCH", path, body)
		hn.wantStatus(rec, 200, "")
		var got kindT
		decode(t, rec.Body.String(), &got)
		return got
	}
	if got := patch(`{"name":"Dogs"}`); got.Name != "Dogs" || got.Tint != 3 || got.DateCount != 1 || got.ID != k.ID {
		t.Errorf("rename only: %+v", got)
	}
	if got := patch(`{"tint":5}`); got.Name != "Dogs" || got.Tint != 5 {
		t.Errorf("retint only: %+v", got)
	}
	if got := patch(`{"name":"Cats","tint":null}`); got.Name != "Cats" || got.Tint != 5 {
		t.Errorf("null tint is no change: %+v", got)
	}
	if got := patch(`{"name":null,"tint":1}`); got.Name != "Cats" || got.Tint != 1 {
		t.Errorf("null name is no change: %+v", got)
	}
	if got := patch(`{"name":"CATS"}`); got.Name != "CATS" { // a case-only self-rename succeeds
		t.Errorf("case-only self-rename: %+v", got)
	}
	for _, body := range []string{`{}`, ``, `   `, `{"name":null}`, `{"tint":null}`, `{"name":null,"tint":null}`, `null`} {
		hn.wantStatus(hn.as(alice, "PATCH", path, body), 400, "invalid_name")
	}
}

func TestKindsPatchBareBadTint(t *testing.T) {
	hn := newHarness(t)
	k := hn.mkKind(alice, "Pets", 3)
	for _, body := range []string{`{"tint":9}`, `{"tint":-1}`} {
		hn.wantStatus(hn.as(alice, "PATCH", fmt.Sprintf("/api/kinds/%d", k.ID), body), 400, "invalid_setting")
	}
}

func TestKindsCreateBodyErrorBeatsTooMany(t *testing.T) {
	hn := newHarness(t)
	for i := 0; i < maxCustomKinds; i++ {
		hn.mkKind(alice, fmt.Sprintf("k%d", i), 0)
	}
	hn.wantStatus(hn.as(alice, "POST", "/api/kinds", `{"name":""}`), 400, "invalid_name")
}

func TestKindsPatchDuplicateNames(t *testing.T) {
	hn := newHarness(t)
	hn.mkKind(alice, "Pets", 0)
	k := hn.mkKind(alice, "Dogs", 0)
	hn.mkKind(bob, "Cats", 0)
	path := fmt.Sprintf("/api/kinds/%d", k.ID)
	for _, name := range []string{"pets", "Birthday", "anniversary", "Other kinds"} {
		hn.wantStatus(hn.as(alice, "PATCH", path, fmt.Sprintf(`{"name":%q}`, name)), 409, "duplicate_kind")
	}
	hn.wantStatus(hn.as(alice, "PATCH", path, `{"name":"Cats"}`), 200, "") // bob's custom does not clash
}

func TestKindsPatchOrdering(t *testing.T) {
	hn := newHarness(t)
	mine := hn.mkKind(alice, "Pets", 0)
	theirs := hn.mkKind(bob, "Cats", 0)
	bad := `{"name":""}`
	good := `{"name":"Renamed"}`
	cases := []struct {
		name, id, body string
		status         int
		code           string
	}{
		{"foreign id, valid body", fmt.Sprint(theirs.ID), good, 404, "kind_not_found"},
		{"missing id, valid body", "9999", good, 404, "kind_not_found"},
		{"non-numeric id, valid body", "abc", good, 404, "kind_not_found"},
		{"zero id", "0", good, 404, "kind_not_found"},
		{"negative id", "-4", good, 404, "kind_not_found"},
		{"foreign id, invalid body", fmt.Sprint(theirs.ID), bad, 400, "invalid_name"},
		{"missing id, invalid body", "9999", bad, 400, "invalid_name"},
		{"non-numeric id, invalid body", "abc", bad, 404, "kind_not_found"},
		{"Birthday", "1", good, 403, "builtin_kind_immutable"},
		{"Anniversary", "2", good, 403, "builtin_kind_immutable"},
		{"Other kinds", "3", good, 403, "builtin_kind_immutable"},
		{"built-in, invalid body", "1", bad, 403, "builtin_kind_immutable"},
		{"built-in, empty body", "3", ``, 403, "builtin_kind_immutable"},
		{"own, valid body", fmt.Sprint(mine.ID), good, 200, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			hn.wantStatus(hn.as(alice, "PATCH", "/api/kinds/"+c.id, c.body), c.status, c.code)
		})
	}
	if got := hn.kindList(bob); got[2].Name != "Cats" {
		t.Errorf("bob's kind changed: %+v", got)
	}
}

func TestKindsDeleteWithoutDates(t *testing.T) {
	hn := newHarness(t)
	for i, body := range []string{``, `{}`, `{"target_kind_id":null}`, `   `, " \n"} {
		k := hn.mkKind(alice, fmt.Sprintf("k%d", i), 0)
		hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/kinds/%d", k.ID), body), 204, "")
	}
	if got := kindNames(hn.kindList(alice)); !slices.Equal(got, []string{"Birthday", "Anniversary"}) {
		t.Errorf("kinds left %v", got)
	}
	// A supplied target is still validated, even though no date needs it.
	k := hn.mkKind(alice, "x", 0)
	path := fmt.Sprintf("/api/kinds/%d", k.ID)
	hn.wantStatus(hn.as(alice, "DELETE", path, `{"target_kind_id":3}`), 400, "invalid_kind_target")
	hn.wantStatus(hn.as(alice, "DELETE", path, fmt.Sprintf(`{"target_kind_id":%d}`, k.ID)), 400, "invalid_kind_target")
	hn.wantStatus(hn.as(alice, "DELETE", path, `{"target_kind_id":2}`), 204, "")
}

func TestKindsDeleteOrdering(t *testing.T) {
	hn := newHarness(t)
	mine := hn.mkKind(alice, "Pets", 0)
	theirs := hn.mkKind(bob, "Cats", 0)
	valid := `{"target_kind_id":1}`
	cases := []struct {
		name, id, body string
		status         int
		code           string
	}{
		{"foreign, valid body", fmt.Sprint(theirs.ID), valid, 404, "kind_not_found"},
		{"missing, valid body", "9999", valid, 404, "kind_not_found"},
		{"non-numeric, valid body", "abc", valid, 404, "kind_not_found"},
		{"non-numeric, malformed body", "abc", `{`, 404, "kind_not_found"},
		{"Birthday", "1", valid, 403, "builtin_kind_immutable"},
		{"Anniversary", "2", valid, 403, "builtin_kind_immutable"},
		{"Other kinds", "3", valid, 403, "builtin_kind_immutable"},
		{"built-in, malformed body", "1", `{`, 403, "builtin_kind_immutable"},
		{"foreign, malformed body", fmt.Sprint(theirs.ID), `{`, 400, "invalid_kind_target"},
		{"own, malformed body", fmt.Sprint(mine.ID), `{`, 400, "invalid_kind_target"},
		{"own, string target", fmt.Sprint(mine.ID), `{"target_kind_id":"1"}`, 400, "invalid_kind_target"},
		{"own, float target", fmt.Sprint(mine.ID), `{"target_kind_id":1.5}`, 400, "invalid_kind_target"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			hn.wantStatus(hn.as(alice, "DELETE", "/api/kinds/"+c.id, c.body), c.status, c.code)
		})
	}
	if n := len(hn.kindList(bob)); n != 3 {
		t.Errorf("bob has %d kinds, want 3", n)
	}
	if n := len(hn.kindList(alice)); n != 3 {
		t.Errorf("alice has %d kinds, want 3", n)
	}
}

func TestKindsDeleteReassignsDates(t *testing.T) {
	hn := newHarness(t)
	k := hn.mkKind(alice, "Pets", 0)
	other := hn.mkKind(alice, "Trips", 0)
	d1 := hn.create(alice, sam)
	d2 := hn.create(alice, sam)
	d3 := hn.create(alice, sam)
	hn.setKind(d1.ID, k.ID)
	hn.setKind(d2.ID, k.ID)
	hn.setKind(d3.ID, other.ID)
	path := fmt.Sprintf("/api/kinds/%d", k.ID)

	hn.wantStatus(hn.as(alice, "DELETE", path, fmt.Sprintf(`{"target_kind_id":%d}`, other.ID)), 204, "")
	for _, id := range []int64{d1.ID, d2.ID, d3.ID} {
		if got := hn.kindOfDate(id); got != other.ID {
			t.Errorf("date %d kind %d, want %d", id, got, other.ID)
		}
	}
	if slices.Contains(kindNames(hn.kindList(alice)), "Pets") {
		t.Error("Pets still listed after delete")
	}
	hn.wantStatus(hn.as(alice, "DELETE", path, `{}`), 404, "kind_not_found")

	// A built-in target works too.
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/kinds/%d", other.ID), `{"target_kind_id":2}`), 204, "")
	for _, id := range []int64{d1.ID, d2.ID, d3.ID} {
		if got := hn.kindOfDate(id); got != kindAnniversaryID {
			t.Errorf("date %d kind %d, want Anniversary", id, got)
		}
	}
}

func TestKindsDeleteBadTargetsChangeNothing(t *testing.T) {
	hn := newHarness(t)
	k := hn.mkKind(alice, "Pets", 0)
	theirs := hn.mkKind(bob, "Cats", 0)
	d := hn.create(alice, sam)
	hn.setKind(d.ID, k.ID)
	path := fmt.Sprintf("/api/kinds/%d", k.ID)
	for _, body := range []string{
		``, `{}`, `{"target_kind_id":null}`, // dates exist, no target
		`{"target_kind_id":3}`,                          // Other kinds
		fmt.Sprintf(`{"target_kind_id":%d}`, theirs.ID), // foreign
		`{"target_kind_id":9999}`,                       // missing
		fmt.Sprintf(`{"target_kind_id":%d}`, k.ID),      // itself
		`{"target_kind_id":0}`, `{"target_kind_id":-1}`,
	} {
		hn.wantStatus(hn.as(alice, "DELETE", path, body), 400, "invalid_kind_target")
		if got := hn.kindOfDate(d.ID); got != k.ID {
			t.Fatalf("%q moved the date to %d", body, got)
		}
		if !slices.Contains(kindNames(hn.kindList(alice)), "Pets") {
			t.Fatalf("%q deleted the kind", body)
		}
	}
}

func TestKindsDeleteFailureRollsBack(t *testing.T) {
	hn := newHarness(t)
	k := hn.mkKind(alice, "Pets", 0)
	d := hn.create(alice, sam)
	hn.setKind(d.ID, k.ID)
	hn.store.failReassignKind = errBoom
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/kinds/%d", k.ID), `{"target_kind_id":1}`), 500, "internal")
	if got := hn.kindOfDate(d.ID); got != k.ID {
		t.Errorf("date kind %d after a failed delete, want %d", got, k.ID)
	}
	if !slices.Contains(kindNames(hn.kindList(alice)), "Pets") {
		t.Error("kind gone after a failed delete")
	}
}
