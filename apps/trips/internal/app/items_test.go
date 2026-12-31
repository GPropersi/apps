package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

const typeGoodBody = `{"name":"Spa","icon":"star","tint":2,"version":1}`

func typesURL(tripID int64) string { return tripURL(tripID) + "/types" }

func typeURL(tripID, typeID int64) string { return fmt.Sprintf("%s/types/%d", tripURL(tripID), typeID) }

// seedType stores a type of a trip at the given version.
func seedType(st *fakeStore, tripID int64, name string, version int64) int64 {
	return st.seedCustomType(db.CustomType{TripID: tripID, Name: name, Icon: "star", Tint: 1, Version: version})
}

// seedTypeItem stores an item that uses the type.
func seedTypeItem(st *fakeStore, tripID, typeID int64, title, start string, end *string, version int64) int64 {
	it := db.Item{TripID: tripID, Type: "custom", CustomTypeID: pgInt8(typeID), Title: title, StartDate: dateOf(start),
		TimeZone: "UTC", Version: version}
	if end != nil {
		it.EndDate = dateOf(*end)
	}
	return st.seedItem(it)
}

type typeResp struct {
	Type typeOut `json:"type"`
}

type typesResp struct {
	Types []typeOut `json:"types"`
}

type conflictResp struct {
	Error   string  `json:"error"`
	Current typeOut `json:"current"`
}

func listTypes(t *testing.T, hn *harness, who string, tripID int64) []typeOut {
	t.Helper()
	rec := hn.as(who, req{method: "GET", path: typesURL(tripID)})
	if rec.Code != 200 {
		t.Fatalf("list types = %d %q", rec.Code, rec.Body.String())
	}
	var got typesResp
	decode(t, rec.Body.String(), &got)
	return got.Types
}

func TestTypeRoundTrip(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	rec := hn.as(pEditor, req{method: "POST", path: typesURL(id), body: `{"name":"  Spa day ","icon":"star","tint":2}`})
	if rec.Code != 201 {
		t.Fatalf("create = %d %q", rec.Code, rec.Body.String())
	}
	var created typeResp
	decode(t, rec.Body.String(), &created)
	if c := created.Type; c.Name != "Spa day" || c.Icon != "star" || c.Tint != 2 || c.Version != 1 || c.ID == 0 || c.UpdatedAt == "" {
		t.Fatalf("created = %+v", c)
	}
	rec = hn.as(pOwner, req{method: "PUT", path: typeURL(id, created.Type.ID), body: `{"name":"Spa","icon":"sun","tint":4,"version":1}`})
	if rec.Code != 200 {
		t.Fatalf("rename = %d %q", rec.Code, rec.Body.String())
	}
	var renamed typeResp
	decode(t, rec.Body.String(), &renamed)
	if c := renamed.Type; c.Name != "Spa" || c.Icon != "sun" || c.Tint != 4 || c.Version != 2 || c.ID != created.Type.ID {
		t.Fatalf("renamed = %+v", c)
	}
	if got := listTypes(t, hn, pViewer, id); len(got) != 1 || got[0] != renamed.Type {
		t.Fatalf("list = %+v, want the renamed type", got)
	}
	rec = hn.as(pEditor, req{method: "DELETE", path: typeURL(id, created.Type.ID), body: `{"version":2}`})
	if rec.Code != 204 || rec.Body.Len() != 0 {
		t.Fatalf("delete = %d %q", rec.Code, rec.Body.String())
	}
	rec = hn.as(pViewer, req{method: "GET", path: typesURL(id)})
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"types":[]}` {
		t.Fatalf("empty list = %d %q, want {\"types\":[]}", rec.Code, rec.Body.String())
	}
}

func TestTypeReads(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	draft := seedFull(hn.store, "draft", 1)
	seedType(hn.store, id, "Spa", 1)
	seedType(hn.store, draft, "Hidden", 1)
	for _, who := range []string{pOwner, pEditor, pViewer} {
		if got := listTypes(t, hn, who, id); len(got) != 1 {
			t.Errorf("%s list = %+v", who, got)
		}
	}
	wantCode(t, "stranger", hn.as(pStranger, req{method: "GET", path: typesURL(id)}), 404, "trip_not_found")
	wantCode(t, "missing trip", hn.as(pOwner, req{method: "GET", path: typesURL(id + 100)}), 404, "trip_not_found")
	wantCode(t, "bad trip id", hn.as(pOwner, req{method: "GET", path: "/api/trips/01/types"}), 404, "trip_not_found")
	// A draft is reachable only by its owner.
	wantCode(t, "draft editor", hn.as(pEditor, req{method: "GET", path: typesURL(draft)}), 404, "trip_not_found")
	wantCode(t, "draft viewer", hn.as(pViewer, req{method: "GET", path: typesURL(draft)}), 404, "trip_not_found")
	if got := listTypes(t, hn, pOwner, draft); len(got) != 1 || got[0].Name != "Hidden" {
		t.Errorf("draft owner list = %+v", got)
	}
	// Types of another trip never leak in.
	if got := listTypes(t, hn, pOwner, id); len(got) != 1 || got[0].Name != "Spa" {
		t.Errorf("list = %+v", got)
	}
}

func TestTypeListOrder(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	// Seeded in this order the ids are 1..6. The real unique index forbids two names equal under lower(), but the sort's
	// tie-break by id is still part of the contract.
	for _, n := range []string{"Zed", "éclair", "ab", "apple", "a b", "Apple"} {
		seedType(hn.store, id, n, 1)
	}
	var names []string
	for _, ty := range listTypes(t, hn, pViewer, id) {
		names = append(names, ty.Name)
	}
	if got, want := strings.Join(names, "|"), "a b|ab|apple|Apple|Zed|éclair"; got != want {
		t.Fatalf("order = %q, want %q", got, want)
	}
}

func TestTypeValidationPrecedence(t *testing.T) {
	longName := strings.Repeat("n", 41)
	for _, c := range []struct{ name, body, code string }{
		{"missing name", `{"icon":"star","tint":1,"version":1}`, "invalid_name"},
		{"blank name", `{"name":"   ","icon":"star","tint":1,"version":1}`, "invalid_name"},
		{"41 runes", `{"name":"` + longName + `","icon":"star","tint":1,"version":1}`, "invalid_name"},
		{"NUL", `{"name":"a\u0000b","icon":"star","tint":1,"version":1}`, "invalid_name"},
		{"number name", `{"name":5,"icon":"star","tint":1,"version":1}`, "invalid_name"},
		{"name beats icon", `{"name":"","icon":"nope","tint":9,"version":0}`, "invalid_name"},
		{"unknown icon", `{"name":"Spa","icon":"nope","tint":1,"version":1}`, "invalid_icon"},
		{"missing icon", `{"name":"Spa","tint":1,"version":1}`, "invalid_icon"},
		{"icon beats tint", `{"name":"Spa","icon":"nope","tint":9,"version":0}`, "invalid_icon"},
		{"tint 6", `{"name":"Spa","icon":"star","tint":6,"version":1}`, "invalid_tint"},
		{"tint -1", `{"name":"Spa","icon":"star","tint":-1,"version":1}`, "invalid_tint"},
		{"tint fraction", `{"name":"Spa","icon":"star","tint":1.5,"version":1}`, "invalid_tint"},
		{"tint string", `{"name":"Spa","icon":"star","tint":"1","version":1}`, "invalid_tint"},
		{"missing tint", `{"name":"Spa","icon":"star","version":1}`, "invalid_tint"},
		{"tint beats version", `{"name":"Spa","icon":"star","tint":6,"version":0}`, "invalid_tint"},
	} {
		hn := newHarness(t)
		id := seedFull(hn.store, "active", 1)
		tid := seedType(hn.store, id, "Existing", 1)
		before := snapshot(hn.store)
		wantCode(t, "create "+c.name, hn.as(pOwner, req{method: "POST", path: typesURL(id), body: c.body}), 400, c.code)
		wantCode(t, "update "+c.name, hn.as(pOwner, req{method: "PUT", path: typeURL(id, tid), body: c.body}), 400, c.code)
		if snapshot(hn.store) != before {
			t.Errorf("%s: a refused write changed rows", c.name)
		}
	}
	// invalid_version applies to update and delete only, and only after the other fields.
	for _, v := range []string{``, `0`, `-1`, `"1"`, `1.5`, `null`, `true`} {
		hn := newHarness(t)
		id := seedFull(hn.store, "active", 1)
		tid := seedType(hn.store, id, "Existing", 1)
		body := `{"name":"Spa","icon":"star","tint":1`
		if v != "" {
			body += `,"version":` + v
		}
		body += `}`
		wantCode(t, "update version "+v, hn.as(pOwner, req{method: "PUT", path: typeURL(id, tid), body: body}), 400, "invalid_version")
		wantCode(t, "delete version "+v, hn.as(pOwner, req{method: "DELETE", path: typeURL(id, tid), body: `{"version":` + orNull(v) + `}`}), 400, "invalid_version")
		if rec := hn.as(pOwner, req{method: "POST", path: typesURL(id), body: body}); rec.Code != 201 {
			t.Errorf("create ignores version %q: %d %q", v, rec.Code, rec.Body.String())
		}
	}
	for _, body := range []string{``, `[]`, `null`, `"x"`, `{`, `5`} {
		hn := newHarness(t)
		id := seedFull(hn.store, "active", 1)
		wantCode(t, "create body "+body, hn.as(pOwner, req{method: "POST", path: typesURL(id), body: body}), 400, "invalid_body")
	}
}

func orNull(v string) string {
	if v == "" {
		return "null"
	}
	return v
}

func TestTypeNullIsAbsentAndGetBodyRoundTrips(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	tid := seedType(hn.store, id, "Spa", 1)
	got := listTypes(t, hn, pOwner, id)
	raw, err := json.Marshal(got[0]) // a typeOut exactly as GET renders it: id, updated_at and all
	if err != nil {
		t.Fatal(err)
	}
	rec := hn.as(pOwner, req{method: "PUT", path: typeURL(id, tid), body: string(raw)})
	if rec.Code != 200 {
		t.Fatalf("round-trip PUT = %d %q", rec.Code, rec.Body.String())
	}
	var put typeResp
	decode(t, rec.Body.String(), &put)
	if put.Type.Name != got[0].Name || put.Type.Icon != got[0].Icon || put.Type.Tint != got[0].Tint || put.Type.Version != 2 {
		t.Fatalf("round-trip stored %+v from %+v", put.Type, got[0])
	}
	for _, c := range []struct{ field, code string }{{"name", "invalid_name"}, {"icon", "invalid_icon"}, {"tint", "invalid_tint"}, {"version", "invalid_version"}} {
		fields := map[string]string{"name": `"Spa"`, "icon": `"star"`, "tint": `1`, "version": `2`}
		fields[c.field] = `null`
		body := fmt.Sprintf(`{"name":%s,"icon":%s,"tint":%s,"version":%s}`, fields["name"], fields["icon"], fields["tint"], fields["version"])
		wantCode(t, "null "+c.field, hn.as(pOwner, req{method: "PUT", path: typeURL(id, tid), body: body}), 400, c.code)
		if c.field != "version" {
			wantCode(t, "create null "+c.field, hn.as(pOwner, req{method: "POST", path: typesURL(id), body: body}), 400, c.code)
		}
	}
}

func TestTypeWriteRoles(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	tid := seedType(hn.store, id, "Spa", 1)
	before := snapshot(hn.store)
	bodies := []string{typeGoodBody, `{}`, `{"name":"","icon":"nope","tint":99,"version":0}`}
	for _, body := range bodies {
		for _, c := range []struct{ method, path string }{{"POST", typesURL(id)}, {"PUT", typeURL(id, tid)}, {"DELETE", typeURL(id, tid)}} {
			wantCode(t, "viewer "+c.method+" "+body, hn.as(pViewer, req{method: c.method, path: c.path, body: body}), 403, "role_denied")
			wantCode(t, "odd role "+c.method+" "+body, hn.as(pOdd, req{method: c.method, path: c.path, body: body}), 403, "role_denied")
			wantCode(t, "stranger "+c.method+" "+body, hn.as(pStranger, req{method: c.method, path: c.path, body: body}), 404, "trip_not_found")
		}
	}
	// A body that is not an object is invalid_body whatever the role.
	wantCode(t, "viewer array body", hn.as(pViewer, req{method: "POST", path: typesURL(id), body: `[]`}), 400, "invalid_body")
	// The record id is parsed before authorize: a viewer with a malformed id is 410, never 403, and so is a stranger.
	for _, who := range []string{pViewer, pStranger, pOwner} {
		for _, m := range []string{"PUT", "DELETE"} {
			wantCode(t, who+" "+m+" 01", hn.as(who, req{method: m, path: typesURL(id) + "/01", body: typeGoodBody}), 410, "item_gone")
		}
	}
	// A missing trip with a malformed id is the same 410; with a well-formed id it is the trip's 404.
	wantCode(t, "missing trip 01", hn.as(pOwner, req{method: "PUT", path: typesURL(id+100) + "/01", body: typeGoodBody}), 410, "item_gone")
	wantCode(t, "missing trip", hn.as(pOwner, req{method: "PUT", path: typeURL(id+100, tid), body: typeGoodBody}), 404, "trip_not_found")
	wantCode(t, "missing trip create", hn.as(pOwner, req{method: "POST", path: typesURL(id + 100), body: typeGoodBody}), 404, "trip_not_found")
	if snapshot(hn.store) != before {
		t.Error("a refused write changed rows")
	}
	// Owner and editor may write.
	for _, who := range []string{pOwner, pEditor} {
		if rec := hn.as(who, req{method: "POST", path: typesURL(id), body: `{"name":"By ` + who + `","icon":"star","tint":1}`}); rec.Code != 201 {
			t.Errorf("%s create = %d %q", who, rec.Code, rec.Body.String())
		}
	}
}

func TestTypeStaleWriteIsA409WithTheCurrentType(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	id := seedFull(hn.store, "active", 1)
	tid := seedType(hn.store, id, "SecretTypeName", 3)
	before := snapshot(hn.store)
	for _, c := range []struct{ method, body string }{
		{"PUT", `{"name":"ZzNewNameQ","icon":"star","tint":1,"version":2}`},
		{"PUT", `{"name":"ZzNewNameQ","icon":"star","tint":1,"version":4}`},
		{"DELETE", `{"version":2}`},
	} {
		rec := hn.as(pEditor, req{method: c.method, path: typeURL(id, tid), body: c.body})
		if rec.Code != 409 {
			t.Fatalf("%s %s = %d %q", c.method, c.body, rec.Code, rec.Body.String())
		}
		var got conflictResp
		decode(t, rec.Body.String(), &got)
		if got.Error != "version_conflict" || got.Current.Version != 3 || got.Current.ID != tid || got.Current.Name != "SecretTypeName" {
			t.Errorf("%s conflict body = %q", c.method, rec.Body.String())
		}
	}
	if snapshot(hn.store) != before {
		t.Error("a stale write changed rows")
	}
	logs := hn.logs.String()
	if !strings.Contains(logs, "type version conflict") || !strings.Contains(logs, "expected=2") || !strings.Contains(logs, "current=3") {
		t.Errorf("conflict not logged with versions: %q", logs)
	}
	for _, leak := range []string{"SecretTypeName", "ZzNewNameQ", pEditor} {
		if strings.Contains(logs, leak) {
			t.Errorf("log leaks %q: %q", leak, logs)
		}
	}
}

func TestTypeGoneIs410(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	other := seedFull(hn.store, "active", 1)
	foreign := seedType(hn.store, other, "Theirs", 1)
	gone := seedType(hn.store, id, "Short lived", 1)
	if rec := hn.as(pOwner, req{method: "DELETE", path: typeURL(id, gone), body: `{"version":1}`}); rec.Code != 204 {
		t.Fatalf("delete = %d", rec.Code)
	}
	before := snapshot(hn.store)
	for _, p := range []string{typeURL(id, gone), typeURL(id, 9999), typeURL(id, foreign), typesURL(id) + "/01", typesURL(id) + "/0",
		typesURL(id) + "/-1", typesURL(id) + "/abc", typesURL(id) + "/%2B1", typesURL(id) + "/99999999999999999999"} {
		for _, c := range []struct{ method, body string }{{"PUT", typeGoodBody}, {"DELETE", `{"version":1}`}} {
			wantCode(t, c.method+" "+p, hn.as(pOwner, req{method: c.method, path: p, body: c.body}), 410, "item_gone")
		}
	}
	if snapshot(hn.store) != before {
		t.Error("a gone write changed rows")
	}
}

func TestTypeDeleteInUseNamesTheItems(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	tid := seedType(hn.store, id, "Spa", 1)
	otherType := seedType(hn.store, id, "Other", 1)
	end := "2027-01-03"
	late := seedTypeItem(hn.store, id, tid, "Late massage", "2027-01-02", nil, 2)
	early := seedTypeItem(hn.store, id, tid, "Early soak", "2027-01-01", &end, 5)
	seedTypeItem(hn.store, id, otherType, "Unrelated", "2027-01-01", nil, 1)
	before := snapshot(hn.store)
	rec := hn.as(pEditor, req{method: "DELETE", path: typeURL(id, tid), body: `{"version":1}`})
	if rec.Code != 409 {
		t.Fatalf("delete = %d %q", rec.Code, rec.Body.String())
	}
	want := fmt.Sprintf(`{"error":"type_in_use","ideas":[],"items":[{"id":%d,"title":"Early soak","start_date":"2027-01-01","end_date":"2027-01-03"},`+
		`{"id":%d,"title":"Late massage","start_date":"2027-01-02","end_date":null}]}`, early, late)
	if got := strings.TrimSpace(rec.Body.String()); got != want {
		t.Fatalf("body = %s\nwant   %s", got, want)
	}
	if snapshot(hn.store) != before {
		t.Error("a refused delete changed rows")
	}
	// The unrelated item uses otherType, so that one is refused too and still exists.
	if rec := hn.as(pEditor, req{method: "DELETE", path: typeURL(id, otherType), body: `{"version":1}`}); rec.Code != 409 {
		t.Fatalf("delete of a type with an item = %d", rec.Code)
	}
	if snapshot(hn.store) != before {
		t.Error("a refused delete changed rows")
	}
	// A type no item uses deletes.
	free := seedType(hn.store, id, "Free", 1)
	if rec := hn.as(pEditor, req{method: "DELETE", path: typeURL(id, free), body: `{"version":1}`}); rec.Code != 204 {
		t.Fatalf("delete of an unused type = %d %q", rec.Code, rec.Body.String())
	}
}

func TestTypeStaleBeatsInUse(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	tid := seedType(hn.store, id, "Spa", 2)
	seedTypeItem(hn.store, id, tid, "Soak", "2027-01-01", nil, 1)
	wantCode(t, "stale delete of a used type", hn.as(pOwner, req{method: "DELETE", path: typeURL(id, tid), body: `{"version":1}`}), 409, "version_conflict")
}

func TestTypeRenameLeavesItemsUnchanged(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	tid := seedType(hn.store, id, "Spa", 1)
	seedTypeItem(hn.store, id, tid, "Soak", "2027-01-01", nil, 4)
	seedTypeItem(hn.store, id, tid, "Massage", "2027-01-02", nil, 9)
	before := fmt.Sprint(hn.store.itemRows())
	rec := hn.as(pOwner, req{method: "PUT", path: typeURL(id, tid), body: `{"name":"Wellness","icon":"heart","tint":3,"version":1}`})
	if rec.Code != 200 {
		t.Fatalf("rename = %d %q", rec.Code, rec.Body.String())
	}
	if after := fmt.Sprint(hn.store.itemRows()); after != before {
		t.Errorf("items changed by a rename:\n%s\n%s", before, after)
	}
}

func TestTypeDuplicateName(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	other := seedFull(hn.store, "active", 1)
	seedType(hn.store, other, "Beach", 1) // another trip's type never conflicts
	spa := seedType(hn.store, id, "Spa", 1)
	cave := seedType(hn.store, id, "Cave", 1)
	for _, name := range []string{"spa", "SPA", "  Spa  ", "travel", "TRAVEL", " Stay", "Food", "activity", "Rest", "explore"} {
		body := `{"name":"` + name + `","icon":"star","tint":1,"version":1}`
		wantCode(t, "create "+name, hn.as(pOwner, req{method: "POST", path: typesURL(id), body: body}), 409, "duplicate_type")
		wantCode(t, "update cave to "+name, hn.as(pOwner, req{method: "PUT", path: typeURL(id, cave), body: body}), 409, "duplicate_type")
	}
	if rec := hn.as(pOwner, req{method: "POST", path: typesURL(id), body: `{"name":"Beach","icon":"star","tint":1}`}); rec.Code != 201 {
		t.Errorf("a name used only by another trip = %d %q", rec.Code, rec.Body.String())
	}
	// The type being updated is excluded from the comparison: icon or tint only, and a case-only rename, succeed.
	version := int64(1)
	for _, body := range []string{`{"name":"Spa","icon":"sun","tint":5,"version":%d}`, `{"name":"SPA","icon":"sun","tint":5,"version":%d}`,
		`{"name":"spa","icon":"sun","tint":5,"version":%d}`} {
		rec := hn.as(pOwner, req{method: "PUT", path: typeURL(id, spa), body: fmt.Sprintf(body, version)})
		if rec.Code != 200 {
			t.Fatalf("own-name update %s = %d %q", body, rec.Code, rec.Body.String())
		}
		version++
	}
}

func TestTypeDuplicateSeenOnlyByTheUniqueIndex(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	tid := seedType(hn.store, id, "Spa", 1)
	hn.store.typeNameViolation = true
	before := snapshot(hn.store)
	wantCode(t, "create", hn.as(pOwner, req{method: "POST", path: typesURL(id), body: `{"name":"Fresh","icon":"star","tint":1}`}), 409, "duplicate_type")
	wantCode(t, "update", hn.as(pOwner, req{method: "PUT", path: typeURL(id, tid), body: `{"name":"Fresh","icon":"star","tint":1,"version":1}`}), 409, "duplicate_type")
	if snapshot(hn.store) != before {
		t.Error("a refused write changed rows")
	}
}

func TestTypeCapIs50(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	id := seedFull(hn.store, "active", 1)
	for i := 0; i < maxTypesPerTrip-1; i++ {
		seedType(hn.store, id, fmt.Sprintf("type %d", i), 1)
	}
	if rec := hn.as(pOwner, req{method: "POST", path: typesURL(id), body: `{"name":"The fiftieth","icon":"star","tint":1}`}); rec.Code != 201 {
		t.Fatalf("50th = %d %q", rec.Code, rec.Body.String())
	}
	before := snapshot(hn.store)
	wantCode(t, "51st", hn.as(pOwner, req{method: "POST", path: typesURL(id), body: `{"name":"The fifty-first","icon":"star","tint":1}`}), 409, "too_many_types")
	if snapshot(hn.store) != before {
		t.Error("the refused 51st changed rows")
	}
	if logs := hn.logs.String(); !strings.Contains(logs, "type cap reached") || !strings.Contains(logs, fmt.Sprintf("count=%d", maxTypesPerTrip)) {
		t.Errorf("type cap not logged with its count: %q", logs)
	}
	// Another trip is unaffected, and an update at the cap still works.
	other := seedFull(hn.store, "active", 1)
	if rec := hn.as(pOwner, req{method: "POST", path: typesURL(other), body: `{"name":"Fresh","icon":"star","tint":1}`}); rec.Code != 201 {
		t.Errorf("other trip create = %d", rec.Code)
	}
	first := hn.store.customTypeRows()[0]
	if rec := hn.as(pOwner, req{method: "PUT", path: typeURL(id, first.ID), body: `{"name":"Renamed","icon":"star","tint":1,"version":1}`}); rec.Code != 200 {
		t.Errorf("update at the cap = %d %q", rec.Code, rec.Body.String())
	}
}

func TestWriteGuardLimits(t *testing.T) {
	ok := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, tooLarge := readBody(r); tooLarge {
			writeError(w, http.StatusRequestEntityTooLarge, "too_large")
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	small, large := writeGuard(maxBody, ok), writeGuard(maxItemBody, ok)
	if maxBody != 4096 || maxItemBody != 65536 {
		t.Fatalf("limits %d and %d, want 4096 and 65536", maxBody, maxItemBody)
	}
	do := func(h http.Handler, size int, chunk bool) int {
		hr := httptest.NewRequest("POST", "/x", strings.NewReader(strings.Repeat("p", size)))
		hr.Host = testHost
		hr.Header.Set("Content-Type", "application/json")
		if chunk {
			hr.ContentLength = -1
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, hr)
		return rec.Code
	}
	for _, chunk := range []bool{false, true} {
		label := fmt.Sprintf("chunk=%v", chunk)
		for _, c := range []struct {
			name string
			h    http.Handler
			size int
			want int
		}{
			{"small at limit", small, maxBody, 204},
			{"small over", small, maxBody + 1, 413},
			{"small refuses 5000", small, 5000, 413},
			{"large takes 5000", large, 5000, 204},
			{"large takes 64 KiB", large, maxItemBody, 204},
			{"large refuses 64 KiB + 1", large, maxItemBody + 1, 413},
		} {
			if got := do(c.h, c.size, chunk); got != c.want {
				t.Errorf("%s %s: %d, want %d", label, c.name, got, c.want)
			}
		}
	}
	// The wrapper methods carry the same limits.
	s := &Server{}
	if got := do(s.stateChanging(ok), 5000, false); got != 413 {
		t.Errorf("stateChanging 5000 = %d", got)
	}
	if got := do(s.stateChangingItems(ok), 5000, false); got != 204 {
		t.Errorf("stateChangingItems 5000 = %d", got)
	}
}
