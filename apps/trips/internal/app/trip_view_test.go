package app

import (
	"net/http/httptest"
	"strings"
	"testing"
)

// viewTypeJSON repeats the literal on purpose, to pin the exact string that the browser suite and the web client depend on.
const (
	plainJSON    = "application/json"
	viewTypeJSON = "application/json; trips=trip-view"
)

type viewResp struct {
	Trip  tripOut   `json:"trip"`
	Items []itemOut `json:"items"`
	Types []typeOut `json:"types"`
	Ideas []ideaOut `json:"ideas"`
	// Members is a pointer to a slice so a missing key differs from an empty list.
	Members *[]memberOut `json:"members"`
}

func viewURL(id int64) string { return tripURL(id) + "/view" }

func wantPlainError(t *testing.T, label string, rec *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	wantCode(t, label, rec, status, code)
	if ct := rec.Header().Get("Content-Type"); ct != plainJSON {
		t.Errorf("%s content type = %q, want %q", label, ct, plainJSON)
	}
}

func TestTripViewMemberRolesGetOneTypedResponse(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	seedType(hn.store, id, "Spa", 1)
	seedFood(hn.store, id, "Lunch", "2027-01-02", 1)
	for _, c := range []struct{ who, role string }{{pOwner, "owner"}, {pEditor, "editor"}, {pViewer, "viewer"}} {
		rec := hn.as(c.who, req{method: "GET", path: viewURL(id)})
		if rec.Code != 200 || rec.Header().Get("Content-Type") != viewTypeJSON {
			t.Fatalf("%s view = %d %q ct %q", c.who, rec.Code, rec.Body.String(), rec.Header().Get("Content-Type"))
		}
		var got viewResp
		decode(t, rec.Body.String(), &got)
		if got.Trip.ID != id || got.Trip.Role != c.role || len(got.Items) != 1 || len(got.Types) != 1 ||
			got.Items[0].Title != "Lunch" || got.Types[0].Name != "Spa" {
			t.Errorf("%s view body %q", c.who, rec.Body.String())
		}
	}
}

func TestTripViewRefusals(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	draft := seedFull(hn.store, "draft", 1)
	for _, c := range []struct {
		label, who, path string
	}{
		{"non-member", pStranger, viewURL(id)},
		{"draft seen by editor", pEditor, viewURL(draft)},
		{"draft seen by viewer", pViewer, viewURL(draft)},
		{"missing trip", pOwner, viewURL(9999)},
		{"leading zero id", pOwner, "/api/trips/01/view"},
		{"non-numeric id", pOwner, "/api/trips/abc/view"},
	} {
		wantPlainError(t, c.label, hn.as(c.who, req{method: "GET", path: c.path}), 404, "trip_not_found")
	}
	wantPlainError(t, "no identity", hn.do(req{method: "GET", path: viewURL(id), noAuth: true}), 401, "unauthenticated")
	rec := hn.as(pOdd, req{method: "GET", path: viewURL(id)})
	wantPlainError(t, "unknown stored role", rec, 403, "role_denied")
	if strings.TrimSpace(rec.Body.String()) != `{"error":"role_denied"}` {
		t.Errorf("odd body %q", rec.Body.String())
	}
	if rec := hn.as(pOwner, req{method: "GET", path: viewURL(draft)}); rec.Code != 200 {
		t.Errorf("owner of draft = %d", rec.Code)
	}
}

func TestTripViewEmptyTripHasEmptyArrays(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	rec := hn.as(pViewer, req{method: "GET", path: viewURL(id)})
	body := rec.Body.String()
	if rec.Code != 200 || rec.Header().Get("Content-Type") != viewTypeJSON || !strings.Contains(body, `"items":[]`) || !strings.Contains(body, `"types":[]`) || !strings.Contains(body, `"ideas":[]`) {
		t.Fatalf("empty view = %d %q", rec.Code, body)
	}
}

func TestTripViewKeepsStoreOrder(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	seedType(hn.store, id, "zoo", 1)
	seedType(hn.store, id, "Alpha", 1)
	seedFood(hn.store, id, "Late", "2027-01-03", 1)
	seedFood(hn.store, id, "Early", "2027-01-01", 1)
	rec := hn.as(pOwner, req{method: "GET", path: viewURL(id)})
	var got viewResp
	decode(t, rec.Body.String(), &got)
	if len(got.Types) != 2 || got.Types[0].Name != "Alpha" || got.Types[1].Name != "zoo" {
		t.Errorf("types %v", got.Types)
	}
	if len(got.Items) != 2 || got.Items[0].Title != "Early" || got.Items[1].Title != "Late" {
		t.Errorf("items %v", got.Items)
	}
}

func TestTripViewStoreFailuresAre500WithPlainJSON(t *testing.T) {
	for _, c := range []struct {
		label string
		set   func(*fakeStore)
	}{
		{"trip store", func(s *fakeStore) { s.failTripStore = errBoom }},
		{"item store", func(s *fakeStore) { s.failItemStore = errBoom }},
		{"type store", func(s *fakeStore) { s.failCustomTypeStore = errBoom }},
		{"idea store", func(s *fakeStore) { s.failIdeaStore = errBoom }},
		{"idea author names", func(s *fakeStore) { s.failIdeaAuthorNames = errBoom }},
	} {
		hn := newHarness(t)
		id := seedFull(hn.store, "active", 1)
		c.set(hn.store)
		rec := hn.as(pOwner, req{method: "GET", path: viewURL(id)})
		wantPlainError(t, c.label, rec, 500, "internal")
		if strings.TrimSpace(rec.Body.String()) != `{"error":"internal"}` {
			t.Errorf("%s: partial body %q", c.label, rec.Body.String())
		}
	}
}
