package app

import (
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

const tripGoodBody = `{"name":"Lisbon","start_date":"2027-05-01","end_date":"2027-05-05","time_zone":"Europe/Lisbon","version":1}`

type tripResp struct {
	Trip    tripOut  `json:"trip"`
	Current *tripOut `json:"current"`
	Trips   []tripOut
	Error   string
}

// as runs a request under another identity; non-GET requests are sent as JSON unless the request says otherwise.
func (hn *harness) as(email string, r req) *httptest.ResponseRecorder {
	hn.t.Helper()
	if r.header == nil {
		r.header = map[string]string{}
	}
	r.header["X-Test-Email"] = email
	if r.method != "GET" && r.header["Content-Type"] == "" {
		r.json = true
	}
	return hn.do(r)
}

func tripURL(id int64) string { return fmt.Sprintf("/api/trips/%d", id) }

func snapshot(st *fakeStore) string {
	return fmt.Sprintf("%v|%v|%v|%v|%v|%v|%v|%v|%v|%v|%v|%v|%v|%v", st.tripRows(), st.tripMemberRows(), st.customTypeRows(), st.itemRows(), st.ideaRows(), st.conversionRows(), st.choiceRows(), st.optionRows(), st.markRows(), st.todoRows(), st.todoAssigneeRows(), st.todoTickRows(), st.snoozeRows(), st.reminderRows())
}

func wantCode(t *testing.T, label string, rec *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	if rec.Code != status {
		t.Errorf("%s = %d %q, want %d %s", label, rec.Code, rec.Body.String(), status, code)
		return
	}
	if code == "-" { // a success: only the status is checked (a 204 has no body)
		return
	}
	wantError(t, rec.Code, rec.Body.String(), code, rec)
}

func TestTripCreateReturnsTheOwnersActiveTrip(t *testing.T) {
	hn := newHarness(t)
	rec := hn.as(pOwner, req{method: "POST", path: "/api/trips", body: tripGoodBody})
	var got tripResp
	decode(t, rec.Body.String(), &got)
	if rec.Code != 201 || got.Trip.Role != "owner" || got.Trip.Status != "active" || got.Trip.Version != 1 || got.Trip.Name != "Lisbon" ||
		got.Trip.StartDate != "2027-05-01" || got.Trip.TimeZone != "Europe/Lisbon" {
		t.Fatalf("create = %d %q", rec.Code, rec.Body.String())
	}
	if rows := hn.store.tripMemberRows(); len(rows) != 1 || rows[0].Email != pOwner || rows[0].Role != "owner" {
		t.Fatalf("member rows %v", rows)
	}
	rec = hn.as(pOwner, req{method: "GET", path: tripURL(got.Trip.ID)})
	var read tripResp
	decode(t, rec.Body.String(), &read)
	if rec.Code != 200 || read.Trip.ID != got.Trip.ID {
		t.Fatalf("get = %d %q", rec.Code, rec.Body.String())
	}
}

func TestTripCreateRefusesAStatusKey(t *testing.T) {
	for _, status := range []string{`"draft"`, `null`, `5`, `"active"`} {
		hn := newHarness(t)
		body := strings.Replace(tripGoodBody, `"version":1`, `"status":`+status, 1)
		wantCode(t, "create status "+status, hn.as(pOwner, req{method: "POST", path: "/api/trips", body: body}), 400, "status_not_allowed")
		if len(hn.store.tripRows()) != 0 || len(hn.store.tripMemberRows()) != 0 {
			t.Errorf("status %s created rows", status)
		}
	}
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	before := snapshot(hn.store)
	for _, status := range []string{`"draft"`, `null`, `5`, `"active"`} {
		body := strings.Replace(tripGoodBody, `"version":1`, `"version":1,"status":`+status, 1)
		wantCode(t, "put status "+status, hn.as(pOwner, req{method: "PUT", path: tripURL(id), body: body}), 400, "status_not_allowed")
	}
	if snapshot(hn.store) != before {
		t.Error("a refused PUT changed rows")
	}
}

func TestTripValidationCodes(t *testing.T) {
	long := strings.Repeat("é", 101)
	cases := []struct{ name, body, code string }{
		{"empty body", ``, "invalid_body"},
		{"not json", `{`, "invalid_body"},
		{"array", `[]`, "invalid_body"},
		{"string", `"x"`, "invalid_body"},
		{"null", `null`, "invalid_body"},
		{"wrong name type", `{"name":5,"start_date":"2027-05-01","end_date":"2027-05-05","time_zone":"UTC","version":1}`, "invalid_body"},
		{"null zone", `{"name":"a","start_date":"2027-05-01","end_date":"2027-05-05","time_zone":null,"version":1}`, "invalid_body"},
		{"missing name", `{"start_date":"2027-05-01","end_date":"2027-05-05","time_zone":"UTC","version":1}`, "invalid_body"},
		{"blank name", `{"name":"   ","start_date":"2027-05-01","end_date":"2027-05-05","time_zone":"UTC","version":1}`, "invalid_name"},
		{"101 runes", `{"name":"` + long + `","start_date":"2027-05-01","end_date":"2027-05-05","time_zone":"UTC","version":1}`, "invalid_name"},
		{"feb 30", `{"name":"a","start_date":"2025-02-30","end_date":"2027-05-05","time_zone":"UTC","version":1}`, "invalid_date"},
		{"year 1899", `{"name":"a","start_date":"1899-12-31","end_date":"1900-01-02","time_zone":"UTC","version":1}`, "invalid_date"},
		{"end before start", `{"name":"a","start_date":"2027-05-05","end_date":"2027-05-01","time_zone":"UTC","version":1}`, "invalid_dates"},
		{"366 days", `{"name":"a","start_date":"2027-01-01","end_date":"2028-01-02","time_zone":"UTC","version":1}`, "invalid_dates"},
		{"zone Local", `{"name":"a","start_date":"2027-05-01","end_date":"2027-05-05","time_zone":"Local","version":1}`, "invalid_zone"},
		{"zone Mars", `{"name":"a","start_date":"2027-05-01","end_date":"2027-05-05","time_zone":"Mars/Base","version":1}`, "invalid_zone"},
		{"zone empty", `{"name":"a","start_date":"2027-05-01","end_date":"2027-05-05","time_zone":"","version":1}`, "invalid_zone"},
		{"two faults", `{"name":"","start_date":"2027-05-01","end_date":"2027-05-05","time_zone":"Mars/Base","version":1}`, "invalid_name"},
		{"status and bad name", `{"name":"","status":"draft","start_date":"2027-05-01","end_date":"2027-05-05","time_zone":"UTC","version":1}`, "status_not_allowed"},
		{"wrong name type and status", `{"name":5,"status":"draft","start_date":"2027-05-01","end_date":"2027-05-05","time_zone":"UTC","version":1}`, "invalid_body"},
	}
	for _, c := range cases {
		hn := newHarness(t)
		wantCode(t, "POST "+c.name, hn.as(pOwner, req{method: "POST", path: "/api/trips", body: c.body}), 400, c.code)
		if len(hn.store.tripRows()) != 0 {
			t.Errorf("POST %s created a trip", c.name)
		}
		id := seedFull(hn.store, "active", 1)
		wantCode(t, "PUT "+c.name, hn.as(pOwner, req{method: "PUT", path: tripURL(id), body: c.body}), 400, c.code)
	}
	// A missing version on PUT, after valid fields.
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	noVersion := strings.Replace(tripGoodBody, `,"version":1`, ``, 1)
	wantCode(t, "PUT no version", hn.as(pOwner, req{method: "PUT", path: tripURL(id), body: noVersion}), 400, "invalid_version")
}

func TestTripVersionBodiesOnPutAndDelete(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	for _, body := range []string{``, `[]`, `"x"`, `null`, `{`} {
		wantCode(t, "DELETE "+body, hn.as(pOwner, req{method: "DELETE", path: tripURL(id), body: body}), 400, "invalid_body")
		wantCode(t, "PUT "+body, hn.as(pOwner, req{method: "PUT", path: tripURL(id), body: body}), 400, "invalid_body")
	}
	for _, v := range []string{`{}`, `{"version":null}`, `{"version":0}`, `{"version":"1"}`, `{"version":1.5}`, `{"version":true}`} {
		wantCode(t, "DELETE "+v, hn.as(pOwner, req{method: "DELETE", path: tripURL(id), body: v}), 400, "invalid_version")
		put := strings.Replace(tripGoodBody, `"version":1`, strings.Trim(v, "{}"), 1)
		if v == `{}` {
			put = strings.Replace(tripGoodBody, `,"version":1`, ``, 1)
		}
		wantCode(t, "PUT "+v, hn.as(pOwner, req{method: "PUT", path: tripURL(id), body: put}), 400, "invalid_version")
	}
}

func TestTripChunkedOversizedBodiesAre413(t *testing.T) {
	big := `{"pad":"` + strings.Repeat("p", 4096) + `"}`
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	for _, c := range []struct{ method, path string }{{"POST", "/api/trips"}, {"PUT", tripURL(id)}, {"DELETE", tripURL(id)}} {
		wantCode(t, "chunked "+c.method, hn.as(pOwner, req{method: c.method, path: c.path, body: big, chunk: true}), 413, "too_large")
		wantCode(t, "sized "+c.method, hn.as(pOwner, req{method: c.method, path: c.path, body: big}), 413, "too_large")
	}
}

func TestTripNameAndZoneAreStoredTrimmed(t *testing.T) {
	hn := newHarness(t)
	body := `{"name":"  Spain  ","start_date":"2027-05-01","end_date":"2027-05-05","time_zone":" Europe/Madrid "}`
	rec := hn.as(pOwner, req{method: "POST", path: "/api/trips", body: body})
	var got tripResp
	decode(t, rec.Body.String(), &got)
	if rec.Code != 201 || got.Trip.Name != "Spain" || got.Trip.TimeZone != "Europe/Madrid" {
		t.Fatalf("create = %d %q", rec.Code, rec.Body.String())
	}
	if rows := hn.store.tripRows(); len(rows) != 1 || rows[0].Name != "Spain" || rows[0].TimeZone != "Europe/Madrid" {
		t.Fatalf("stored %v", rows)
	}
}

func TestTripNonCanonicalIDsAre404ForTheOwner(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	for _, p := range []string{fmt.Sprintf("/api/trips/+%d", id), fmt.Sprintf("/api/trips/00%d", id)} {
		wantCode(t, "GET "+p, hn.as(pOwner, req{method: "GET", path: p}), 404, "trip_not_found")
	}
	if rec := hn.as(pOwner, req{method: "GET", path: tripURL(id)}); rec.Code != 200 {
		t.Fatalf("canonical id = %d", rec.Code)
	}
}

func TestTripUnreachableTripsAreIdentical404s(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	before := snapshot(hn.store)
	badBodies := []string{tripGoodBody, `{"name":"","version":0}`, `{"name":5}`, `{"status":"draft"}`, `{}`}
	var first string // one body for every verb, actor and id form
	for _, method := range []string{"GET", "PUT", "DELETE"} {
		paths := []string{tripURL(id), tripURL(id + 100), "/api/trips/abc", "/api/trips/0", "/api/trips/-1", "/api/trips/99999999999999999999"}
		for i, p := range paths {
			actor := pStranger
			if i == 1 {
				actor = pOwner // a missing trip looks like a stranger's
			}
			bodies := badBodies
			if method == "GET" {
				bodies = []string{""}
			}
			for _, body := range bodies {
				rec := hn.as(actor, req{method: method, path: p, body: body})
				wantCode(t, fmt.Sprintf("%s %s %q", method, p, body), rec, 404, "trip_not_found")
				if first == "" {
					first = rec.Body.String()
				}
				if rec.Body.String() != first {
					t.Errorf("%s %s body %q differs from %q", method, p, rec.Body.String(), first)
				}
			}
		}
	}
	if snapshot(hn.store) != before {
		t.Error("an unreachable-trip request changed rows")
	}
	// Non-object bodies are rejected before any lookup, for a stranger too.
	for _, body := range []string{``, `null`, `[]`, `"x"`} {
		wantCode(t, "stranger PUT "+body, hn.as(pStranger, req{method: "PUT", path: tripURL(id), body: body}), 400, "invalid_body")
		wantCode(t, "stranger DELETE "+body, hn.as(pStranger, req{method: "DELETE", path: tripURL(id), body: body}), 400, "invalid_body")
	}
}

func TestTripWrongRoleIs403WhateverTheBody(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	before := snapshot(hn.store)
	stale := strings.Replace(tripGoodBody, `"version":1`, `"version":9`, 1)
	for _, body := range []string{tripGoodBody, `{"name":"","version":0}`, `{"status":"draft"}`, stale, `{}`} {
		wantCode(t, "viewer PUT "+body, hn.as(pViewer, req{method: "PUT", path: tripURL(id), body: body}), 403, "role_denied")
		wantCode(t, "editor DELETE "+body, hn.as(pEditor, req{method: "DELETE", path: tripURL(id), body: body}), 403, "role_denied")
		wantCode(t, "viewer DELETE "+body, hn.as(pViewer, req{method: "DELETE", path: tripURL(id), body: body}), 403, "role_denied")
	}
	if snapshot(hn.store) != before {
		t.Error("a denied request changed rows")
	}
}

func TestTripCreateAtTheCapIs409AndLogsNoEmail(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	for i := 0; i < maxOwnedTrips; i++ {
		id := hn.store.seedTrip(db.Trip{Name: "T", StartDate: dateOf("2027-01-01"), EndDate: dateOf("2027-01-02"), TimeZone: "UTC", Status: "active", Version: 1})
		hn.store.seedTripMember(id, pOwner, "owner")
	}
	wantCode(t, "create at cap", hn.as(pOwner, req{method: "POST", path: "/api/trips", body: tripGoodBody}), 409, "too_many_trips")
	if len(hn.store.tripRows()) != maxOwnedTrips || len(hn.store.tripMemberRows()) != maxOwnedTrips {
		t.Errorf("rows changed: %d trips, %d members", len(hn.store.tripRows()), len(hn.store.tripMemberRows()))
	}
	log := hn.logs.String()
	if !strings.Contains(log, "trip cap reached") || !strings.Contains(log, "count=200") || strings.Contains(log, pOwner) {
		t.Errorf("log %q", log)
	}
}

func TestTripRoleAndStatusInTheResponse(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	for actor, want := range map[string]string{pOwner: "owner", pEditor: "editor", pViewer: "viewer"} {
		var got tripResp
		rec := hn.as(actor, req{method: "GET", path: tripURL(id)})
		decode(t, rec.Body.String(), &got)
		if rec.Code != 200 || got.Trip.Role != want || got.Trip.Status != "active" {
			t.Errorf("%s GET = %d %q", actor, rec.Code, rec.Body.String())
		}
	}
	draft := seedFull(hn.store, "draft", 1)
	var got tripResp
	rec := hn.as(pOwner, req{method: "GET", path: tripURL(draft)})
	decode(t, rec.Body.String(), &got)
	if rec.Code != 200 || got.Trip.Status != "draft" || got.Trip.Role != "owner" {
		t.Fatalf("draft GET = %d %q", rec.Code, rec.Body.String())
	}
}

func TestTripDraftIsHiddenFromNonOwnersAndTheList(t *testing.T) {
	hn := newHarness(t)
	draft := seedFull(hn.store, "draft", 1)
	before := snapshot(hn.store)
	for _, actor := range []string{pEditor, pViewer} {
		wantCode(t, actor+" GET", hn.as(actor, req{method: "GET", path: tripURL(draft)}), 404, "trip_not_found")
		wantCode(t, actor+" PUT", hn.as(actor, req{method: "PUT", path: tripURL(draft), body: tripGoodBody}), 404, "trip_not_found")
		wantCode(t, actor+" DELETE", hn.as(actor, req{method: "DELETE", path: tripURL(draft), body: `{"version":1}`}), 404, "trip_not_found")
	}
	for _, actor := range []string{pOwner, pEditor, pViewer, pOdd} {
		if rec := hn.as(actor, req{method: "GET", path: "/api/trips"}); strings.TrimSpace(rec.Body.String()) != `{"trips":[]}` {
			t.Errorf("%s list = %q", actor, rec.Body.String())
		}
	}
	if snapshot(hn.store) != before {
		t.Error("rows changed")
	}
	// A member with an unknown role string sees nothing in the list of an active trip either.
	seedFull(hn.store, "active", 1)
	if rec := hn.as(pOdd, req{method: "GET", path: "/api/trips"}); strings.TrimSpace(rec.Body.String()) != `{"trips":[]}` {
		t.Errorf("odd list = %q", rec.Body.String())
	}
	var got tripResp
	rec := hn.as(pViewer, req{method: "GET", path: "/api/trips"})
	decode(t, rec.Body.String(), &got)
	if rec.Code != 200 || len(got.Trips) != 1 || got.Trips[0].Role != "viewer" {
		t.Errorf("viewer list = %d %q", rec.Code, rec.Body.String())
	}
}

func TestTripUnknownRoleIsDeniedOnEveryTripRoute(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	before := snapshot(hn.store)
	wantCode(t, "odd GET", hn.as(pOdd, req{method: "GET", path: tripURL(id)}), 403, "role_denied")
	wantCode(t, "odd PUT", hn.as(pOdd, req{method: "PUT", path: tripURL(id), body: tripGoodBody}), 403, "role_denied")
	wantCode(t, "odd DELETE", hn.as(pOdd, req{method: "DELETE", path: tripURL(id), body: `{"version":1}`}), 403, "role_denied")
	if snapshot(hn.store) != before {
		t.Error("rows changed")
	}
}

func TestTripListIsAnEmptyArrayForANewPerson(t *testing.T) {
	rec := newHarness(t).do(req{method: "GET", path: "/api/trips"})
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"trips":[]}` {
		t.Fatalf("list = %d %q", rec.Code, rec.Body.String())
	}
}

func TestTripUpdateBumpsTheVersion(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	for i, c := range []struct{ actor, role string }{{pEditor, "editor"}, {pOwner, "owner"}} {
		var got tripResp
		old := int64(i + 1)
		body := strings.Replace(tripGoodBody, `"version":1`, fmt.Sprintf(`"version":%d`, old), 1)
		rec := hn.as(c.actor, req{method: "PUT", path: tripURL(id), body: body})
		decode(t, rec.Body.String(), &got)
		if rec.Code != 200 || got.Trip.Name != "Lisbon" || got.Trip.Role != c.role || got.Trip.Version != old+1 {
			t.Fatalf("%s PUT = %d %q", c.actor, rec.Code, rec.Body.String())
		}
		if rows := hn.store.tripRows(); len(rows) != 1 || rows[0].Version != old+1 || rows[0].Name != "Lisbon" || rows[0].Status != "active" {
			t.Fatalf("stored %v", rows)
		}
	}
}

func TestTripStaleWritesAre409WithTheCurrentRecordAndLogNoEmail(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	id := seedFull(hn.store, "active", 3)
	before := snapshot(hn.store)
	for method, body := range map[string]string{"PUT": tripGoodBody, "DELETE": `{"version":1}`} {
		rec := hn.as(pOwner, req{method: method, path: tripURL(id), body: body})
		var got tripResp
		decode(t, rec.Body.String(), &got)
		if rec.Code != 409 || got.Error != "version_conflict" || got.Current == nil || got.Current.Version != 3 || got.Current.Name != "Old" {
			t.Errorf("%s stale = %d %q", method, rec.Code, rec.Body.String())
		}
	}
	if snapshot(hn.store) != before {
		t.Error("a stale write changed rows")
	}
	log := hn.logs.String()
	for _, want := range []string{"trip version conflict", "trip_id=", "expected=1", "current=3", "op="} {
		if !strings.Contains(log, want) {
			t.Errorf("log lacks %q: %s", want, log)
		}
	}
	if strings.Contains(log, pOwner) || strings.Contains(log, "Old") || strings.Contains(log, "Lisbon") {
		t.Errorf("log leaks an email or name: %s", log)
	}
}

func TestTripDeleteIs204ThenNotFound(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	rec := hn.as(pOwner, req{method: "DELETE", path: tripURL(id), body: `{"version":1}`})
	if rec.Code != 204 || rec.Body.Len() != 0 {
		t.Fatalf("delete = %d %q", rec.Code, rec.Body.String())
	}
	wantCode(t, "get after delete", hn.as(pOwner, req{method: "GET", path: tripURL(id)}), 404, "trip_not_found")
}

func TestTripStoreErrorsAre500AndLogNoEmailOrName(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	id := seedFull(hn.store, "active", 1)
	hn.store.failTripStore = errBoom
	for _, c := range []struct{ method, path, body, op string }{
		{"GET", "/api/trips", "", "list trips"},
		{"POST", "/api/trips", tripGoodBody, "create trip"},
		{"GET", tripURL(id), "", "get trip"},
		{"PUT", tripURL(id), tripGoodBody, "update trip"},
		{"DELETE", tripURL(id), `{"version":1}`, "delete trip"},
	} {
		wantCode(t, c.op, hn.as(pOwner, req{method: c.method, path: c.path, body: c.body}), 500, "internal")
		if log := hn.logs.String(); !strings.Contains(log, c.op+" failed") {
			t.Errorf("log lacks %q: %s", c.op+" failed", log)
		}
	}
	log := hn.logs.String()
	if !strings.Contains(log, "class=*errors.errorString") || strings.Contains(log, pOwner) || strings.Contains(log, "Lisbon") || strings.Contains(log, "Old") {
		t.Errorf("log %s", log)
	}
	if strings.Contains(log, "wrapError") {
		t.Errorf("class names the wrapper, not the driver error: %s", log)
	}
}

func TestTripIdentityIsTrimmedAndLowercased(t *testing.T) {
	hn := newHarness(t)
	rec := hn.as(" Alice@Example.TEST ", req{method: "POST", path: "/api/trips", body: tripGoodBody})
	var got tripResp
	decode(t, rec.Body.String(), &got)
	if rec.Code != 201 {
		t.Fatalf("create = %d %q", rec.Code, rec.Body.String())
	}
	if rows := hn.store.tripMemberRows(); len(rows) != 1 || rows[0].Email != "alice@example.test" {
		t.Fatalf("member rows %v", rows)
	}
	if rec := hn.as("alice@example.test", req{method: "GET", path: tripURL(got.Trip.ID)}); rec.Code != 200 {
		t.Errorf("read back = %d %q", rec.Code, rec.Body.String())
	}
	var me struct{ Email string }
	decode(t, hn.as(" Alice@Example.TEST ", req{method: "GET", path: "/api/me"}).Body.String(), &me)
	if me.Email != "alice@example.test" {
		t.Errorf("me email %q", me.Email)
	}
}

func TestEveryTripRouteIsNoStore(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	for _, c := range []struct{ method, path, body string }{
		{"GET", "/api/trips", ""}, {"POST", "/api/trips", tripGoodBody}, {"GET", tripURL(id), ""},
		{"PUT", tripURL(id), tripGoodBody}, {"DELETE", tripURL(id), `{"version":1}`},
		{"GET", "/api/trips/abc", ""}, {"PATCH", tripURL(id), `{}`},
		{"GET", tripURL(id) + "/types", ""}, {"POST", tripURL(id) + "/types", typeGoodBody},
		{"PUT", tripURL(id) + "/types/1", typeGoodBody}, {"DELETE", tripURL(id) + "/types/1", `{"version":1}`},
		{"PUT", tripURL(id) + "/types/01", typeGoodBody},
		{"GET", tripURL(id) + "/items", ""}, {"POST", tripURL(id) + "/items", itemGoodBody},
		{"PUT", tripURL(id) + "/items/1", itemGoodBody}, {"DELETE", tripURL(id) + "/items/1", `{"version":1}`},
		{"PUT", tripURL(id) + "/items/01", itemGoodBody},
		{"POST", tripURL(id) + "/ideas", `{"type":"food","title":"t"}`}, {"PUT", tripURL(id) + "/ideas/1", `{"type":"food","title":"t","version":1}`},
		{"DELETE", tripURL(id) + "/ideas/1", `{"version":1}`}, {"PUT", tripURL(id) + "/ideas/01", `{"version":1}`},
		{"POST", tripURL(id) + "/members", `{"email":"new@x.y"}`}, {"PUT", tripURL(id) + "/members", `{"email":"viewer@x.y","role":"editor"}`},
		{"DELETE", tripURL(id) + "/members", `{"email":"viewer@x.y"}`},
		{"POST", tripURL(id) + "/todos", todoGoodBody}, {"PUT", tripURL(id) + "/todos/1", todoPutBody},
		{"DELETE", tripURL(id) + "/todos/1", `{"version":1}`}, {"PUT", tripURL(id) + "/todos/01", todoPutBody},
		{"PUT", tripURL(id) + "/todos/1/done", `{"done":true,"op_id":"op1"}`}, {"PUT", tripURL(id) + "/todos/01/done", `{"done":true,"op_id":"op1"}`},
	} {
		rec := hn.as(pOwner, req{method: c.method, path: c.path, body: c.body})
		if got := rec.Header().Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s %s (%d): Cache-Control %q, want no-store", c.method, c.path, rec.Code, got)
		}
	}
}

// realWrites are the shipped state-changing trip routes; each must carry the write guard.
func TestEveryTripWriteRouteHasTheWriteGuard(t *testing.T) {
	// limit is the route's body cap; the over-limit case is limit+1 bytes.
	realWrites := []struct {
		method, path string
		limit        int
	}{{"POST", "/api/trips", maxBody}, {"PUT", "/api/trips/1", maxBody}, {"DELETE", "/api/trips/1", maxBody},
		{"PATCH", "/api/settings", maxBody}, {"POST", "/api/trips/1/types", maxBody}, {"PUT", "/api/trips/1/types/1", maxBody},
		{"DELETE", "/api/trips/1/types/1", maxBody}, {"POST", "/api/trips/1/items", maxItemBody},
		{"PUT", "/api/trips/1/items/1", maxItemBody}, {"DELETE", "/api/trips/1/items/1", maxBody},
		{"POST", "/api/trips/1/ideas", maxItemBody}, {"PUT", "/api/trips/1/ideas/1", maxItemBody}, {"DELETE", "/api/trips/1/ideas/1", maxItemBody},
		{"POST", "/api/trips/1/ideas/1/add-to-plan", maxItemBody}, {"POST", "/api/trips/1/items/1/undo-add-to-plan", maxItemBody},
		{"POST", "/api/trips/1/choices", maxBody}, {"PUT", "/api/trips/1/choices/1", maxBody}, {"DELETE", "/api/trips/1/choices/1", maxBody},
		{"PUT", "/api/trips/1/marks", maxBody},
		{"POST", "/api/trips/1/todos", maxItemBody}, {"PUT", "/api/trips/1/todos/1", maxItemBody}, {"DELETE", "/api/trips/1/todos/1", maxBody},
		{"PUT", "/api/trips/1/todos/1/done", maxBody},
		{"POST", "/api/trips/1/members", maxBody}, {"PUT", "/api/trips/1/members", maxBody}, {"DELETE", "/api/trips/1/members", maxBody}}
	for _, w := range realWrites {
		hn := newHarness(t)
		seedFull(hn.store, "active", 1)
		before := snapshot(hn.store)
		for name, c := range map[string]struct {
			header map[string]string
			json   bool
			body   string
			status int
			code   string
		}{
			"foreign origin": {map[string]string{"Origin": "https://evil.example"}, true, tripGoodBody, 403, "cross_site"},
			"cross-site":     {map[string]string{"Sec-Fetch-Site": "cross-site"}, true, tripGoodBody, 403, "cross_site"},
			"text/plain":     {map[string]string{"Content-Type": "text/plain"}, false, tripGoodBody, 415, "unsupported_media_type"},
			"over the limit": {nil, true, strings.Repeat("p", w.limit+1), 413, "too_large"},
		} {
			rec := hn.do(req{method: w.method, path: w.path, json: c.json, body: c.body, header: c.header})
			wantCode(t, w.method+" "+w.path+" "+name, rec, c.status, c.code)
		}
		if snapshot(hn.store) != before {
			t.Errorf("%s %s guard failures changed rows", w.method, w.path)
		}
	}
}
