package app

import (
	"fmt"
	"strings"
	"testing"
)

// The pinned order of checks on a type write: validation (400) before load (410), stale (409) before a rule refusal
// (duplicate_type), and a duplicate before the cap.

func TestTypeStaleBeatsDuplicate(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	seedType(hn.store, id, "Spa", 1)
	cave := seedType(hn.store, id, "Cave", 3)
	wantCode(t, "stale and duplicate", hn.as(pOwner, req{method: "PUT", path: typeURL(id, cave),
		body: `{"name":"spa","icon":"star","tint":1,"version":2}`}), 409, "version_conflict")
}

func TestTypeValidationBeatsGone(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	wantCode(t, "PUT invalid icon on a missing type", hn.as(pOwner, req{method: "PUT", path: typeURL(id, 9999),
		body: `{"name":"Spa","icon":"nope","tint":1,"version":1}`}), 400, "invalid_icon")
	wantCode(t, "DELETE version 0 on a missing type", hn.as(pOwner, req{method: "DELETE", path: typeURL(id, 9999),
		body: `{"version":0}`}), 400, "invalid_version")
}

func TestTypeWritesOnADraftAreHiddenFromEveryoneButTheOwner(t *testing.T) {
	hn := newHarness(t)
	draft := seedFull(hn.store, "draft", 1)
	tid := seedType(hn.store, draft, "Spa", 1)
	before := snapshot(hn.store)
	for _, who := range []string{pEditor, pViewer, pStranger} {
		wantCode(t, who+" create", hn.as(who, req{method: "POST", path: typesURL(draft), body: typeGoodBody}), 404, "trip_not_found")
		wantCode(t, who+" update", hn.as(who, req{method: "PUT", path: typeURL(draft, tid), body: typeGoodBody}), 404, "trip_not_found")
		wantCode(t, who+" delete", hn.as(who, req{method: "DELETE", path: typeURL(draft, tid), body: `{"version":1}`}), 404, "trip_not_found")
	}
	if snapshot(hn.store) != before {
		t.Error("a hidden draft was written")
	}
	if rec := hn.as(pOwner, req{method: "POST", path: typesURL(draft), body: `{"name":"Mine","icon":"star","tint":1}`}); rec.Code != 201 {
		t.Errorf("owner create on a draft = %d %q", rec.Code, rec.Body.String())
	}
}

func TestTypeBodyIsCheckedBeforeTheRecordID(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	tid := seedType(hn.store, id, "Spa", 1)
	for _, body := range []string{`[]`, ``, `null`} {
		wantCode(t, "PUT 01 "+body, hn.as(pViewer, req{method: "PUT", path: typesURL(id) + "/01", body: body}), 400, "invalid_body")
		wantCode(t, "DELETE 01 "+body, hn.as(pViewer, req{method: "DELETE", path: typesURL(id) + "/01", body: body}), 400, "invalid_body")
		wantCode(t, "DELETE "+body, hn.as(pOwner, req{method: "DELETE", path: typeURL(id, tid), body: body}), 400, "invalid_body")
	}
	wantCode(t, "PUT 01 oversized", hn.as(pViewer, req{method: "PUT", path: typesURL(id) + "/01", body: strings.Repeat("p", 5000)}), 413, "too_large")
}

func TestTypeStoreFailureIs500WithoutNames(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	id := seedFull(hn.store, "active", 1)
	tid := seedType(hn.store, id, "SecretTypeName", 1)
	hn.store.failCustomTypeStore = errBoom
	for _, c := range []struct{ method, path, body string }{
		{"GET", typesURL(id), ""},
		{"POST", typesURL(id), `{"name":"ZzFresh","icon":"star","tint":1}`},
		{"PUT", typeURL(id, tid), `{"name":"ZzFresh","icon":"star","tint":1,"version":1}`},
		{"DELETE", typeURL(id, tid), `{"version":1}`},
	} {
		wantCode(t, c.method, hn.as(pOwner, req{method: c.method, path: c.path, body: c.body}), 500, "internal")
	}
	logs := hn.logs.String()
	if !strings.Contains(logs, "list types failed") || !strings.Contains(logs, "delete type failed") {
		t.Errorf("failures not logged by operation: %q", logs)
	}
	for _, leak := range []string{"SecretTypeName", "ZzFresh", pOwner} {
		if strings.Contains(logs, leak) {
			t.Errorf("log leaks %q", leak)
		}
	}
}

func TestTypeDuplicateIsCheckedBeforeTheCap(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	for i := 0; i < maxTypesPerTrip; i++ {
		seedType(hn.store, id, fmt.Sprintf("type %d", i), 1)
	}
	wantCode(t, "duplicate at the cap", hn.as(pOwner, req{method: "POST", path: typesURL(id),
		body: `{"name":"TYPE 3","icon":"star","tint":1}`}), 409, "duplicate_type")
	wantCode(t, "fresh at the cap", hn.as(pOwner, req{method: "POST", path: typesURL(id),
		body: `{"name":"fresh","icon":"star","tint":1}`}), 409, "too_many_types")
}
