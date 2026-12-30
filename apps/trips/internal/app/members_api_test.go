package app

import (
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
)

func membersURL(id int64) string { return tripURL(id) + "/members" }

func decodeMemberList(t *testing.T, rec *httptest.ResponseRecorder) []memberOut {
	t.Helper()
	var got struct {
		Members []memberOut `json:"members"`
	}
	decode(t, rec.Body.String(), &got)
	return got.Members
}

func memberKey(list []memberOut) string {
	parts := make([]string, 0, len(list))
	for _, m := range list {
		parts = append(parts, m.Email+":"+m.Role)
	}
	return strings.Join(parts, ",")
}

func TestMemberRoutesHappyPaths(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	rec := hn.as(pOwner, req{method: "POST", path: membersURL(id), body: `{"email":" New@X.y "}`})
	if rec.Code != 201 {
		t.Fatalf("add = %d %q", rec.Code, rec.Body.String())
	}
	if got := memberKey(decodeMemberList(t, rec)); !strings.HasPrefix(got, "owner@x.y:owner,") || !strings.Contains(got, "new@x.y:viewer") {
		t.Errorf("add list %q", got)
	}
	rec = hn.as(pOwner, req{method: "PUT", path: membersURL(id), body: `{"email":"new@x.y","role":"editor"}`})
	if rec.Code != 200 || !strings.Contains(memberKey(decodeMemberList(t, rec)), "new@x.y:editor") {
		t.Fatalf("set role = %d %q", rec.Code, rec.Body.String())
	}
	rec = hn.as(pOwner, req{method: "DELETE", path: membersURL(id), body: `{"email":"new@x.y"}`})
	if rec.Code != 200 || strings.Contains(memberKey(decodeMemberList(t, rec)), "new@x.y") {
		t.Fatalf("remove = %d %q", rec.Code, rec.Body.String())
	}
}

func TestMemberRouteErrorMap(t *testing.T) {
	type c struct {
		label, method, who, body string
		status                   int
		code                     string
		draft                    bool
	}
	for _, tc := range []c{
		{"add invalid email", "POST", pOwner, `{"email":"abc"}`, 400, "invalid_email", false},
		{"add non-string email", "POST", pOwner, `{"email":5}`, 400, "invalid_email", false},
		{"add invalid role", "POST", pOwner, `{"email":"n@x.y","role":"owner"}`, 400, "invalid_role", false},
		{"add self share", "POST", pOwner, `{"email":"owner@x.y"}`, 400, "self_share", false},
		{"add already member", "POST", pOwner, `{"email":"viewer@x.y"}`, 409, "already_member", false},
		{"add draft", "POST", pOwner, `{"email":"n@x.y"}`, 409, "draft_not_shareable", true},
		{"add editor denied", "POST", pEditor, `{"email":"n@x.y"}`, 403, "role_denied", false},
		{"add viewer bad body type denied", "POST", pViewer, `{"email":5}`, 403, "role_denied", false},
		{"add stranger bad body type hidden", "POST", pStranger, `{"email":5}`, 404, "trip_not_found", false},
		{"add stranger", "POST", pStranger, `{"email":"n@x.y"}`, 404, "trip_not_found", false},
		{"role missing", "PUT", pOwner, `{"email":"viewer@x.y"}`, 400, "invalid_role", false},
		{"role owner value", "PUT", pOwner, `{"email":"viewer@x.y","role":"owner"}`, 400, "invalid_role", false},
		{"role unknown member", "PUT", pOwner, `{"email":"nobody@x.y","role":"editor"}`, 404, "member_not_found", false},
		{"role owner row", "PUT", pOwner, `{"email":"owner@x.y","role":"viewer"}`, 409, "owner_fixed", false},
		{"role viewer denied", "PUT", pViewer, `{"email":"editor@x.y","role":"viewer"}`, 403, "role_denied", false},
		{"remove unknown", "DELETE", pOwner, `{"email":"nobody@x.y"}`, 404, "member_not_found", false},
		{"remove owner", "DELETE", pOwner, `{"email":"owner@x.y"}`, 409, "owner_fixed", false},
		{"remove invalid email", "DELETE", pOwner, `{"email":"abc"}`, 400, "invalid_email", false},
		{"remove non-string email", "DELETE", pOwner, `{"email":5}`, 400, "invalid_email", false},
		{"remove editor denied", "DELETE", pEditor, `{"email":"viewer@x.y"}`, 403, "role_denied", false},
		{"unknown key owner", "POST", pOwner, `{"email":"n@x.y","extra":1}`, 400, "invalid_body", false},
		{"unknown key stranger", "POST", pStranger, `{"email":"n@x.y","extra":1}`, 400, "invalid_body", false},
		{"unknown key editor", "DELETE", pEditor, `{"email":"n@x.y","x":1}`, 400, "invalid_body", false},
		{"role stranger", "PUT", pStranger, `{"email":"viewer@x.y","role":"editor"}`, 404, "trip_not_found", false},
		{"remove stranger", "DELETE", pStranger, `{"email":"viewer@x.y"}`, 404, "trip_not_found", false},
		{"unknown key viewer", "PUT", pViewer, `{"email":"n@x.y","role":"viewer","x":1}`, 400, "invalid_body", false},
		{"not an object", "DELETE", pOwner, `["a"]`, 400, "invalid_body", false},
		{"empty body", "POST", pOwner, ``, 400, "invalid_body", false},
		{"trailing data", "POST", pOwner, `{"email":"n@x.y"} {}`, 400, "invalid_body", false},
	} {
		hn := newHarness(t)
		status := "active"
		if tc.draft {
			status = "draft"
		}
		id := seedFull(hn.store, status, 1)
		before := snapshot(hn.store)
		wantCode(t, tc.label, hn.as(tc.who, req{method: tc.method, path: membersURL(id), body: tc.body}), tc.status, tc.code)
		if snapshot(hn.store) != before {
			t.Errorf("%s changed rows", tc.label)
		}
	}
}

func TestMemberRouteTooManyMembers(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	for i := len(hn.store.tripMemberRows()); i < maxTripMembers; i++ {
		hn.store.seedTripMember(id, fmt.Sprintf("p%02d@x.y", i), "viewer")
	}
	wantCode(t, "31st person", hn.as(pOwner, req{method: "POST", path: membersURL(id), body: `{"email":"last@x.y"}`}), 409, "too_many_members")
}

func TestMemberRoutePutWithoutRoleLeavesRoleUnchanged(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	wantCode(t, "put no role", hn.as(pOwner, req{method: "PUT", path: membersURL(id), body: `{"email":"viewer@x.y"}`}), 400, "invalid_role")
	for _, m := range hn.store.tripMemberRows() {
		if m.Email == pViewer && m.Role != "viewer" {
			t.Errorf("viewer role became %q", m.Role)
		}
	}
}

func TestMemberWritesRefuseCrossSiteAndNonJSON(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	before := snapshot(hn.store)
	for _, m := range []string{"POST", "PUT", "DELETE"} {
		wantCode(t, m+" cross-site", hn.do(req{method: m, path: membersURL(id), json: true, body: `{"email":"n@x.y","role":"viewer"}`,
			header: map[string]string{"X-Test-Email": pOwner, "Sec-Fetch-Site": "cross-site"}}), 403, "cross_site")
		wantCode(t, m+" text/plain", hn.do(req{method: m, path: membersURL(id), body: `{"email":"n@x.y"}`,
			header: map[string]string{"X-Test-Email": pOwner, "Content-Type": "text/plain"}}), 415, "unsupported_media_type")
	}
	if snapshot(hn.store) != before {
		t.Error("refused writes changed rows")
	}
}

func TestTripViewListsMembersOwnerFirstForEveryRole(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	for _, who := range []string{pOwner, pEditor, pViewer} {
		rec := hn.as(who, req{method: "GET", path: viewURL(id)})
		var got viewResp
		decode(t, rec.Body.String(), &got)
		const want = "owner@x.y:owner,editor@x.y:editor,odd@x.y:admin,viewer@x.y:viewer"
		if rec.Code != 200 || got.Members == nil || memberKey(*got.Members) != want {
			t.Errorf("%s view members %q", who, rec.Body.String())
		}
	}
	a := hn.as(pStranger, req{method: "GET", path: viewURL(id)})
	b := hn.as(pStranger, req{method: "GET", path: viewURL(9999)})
	if a.Code != 404 || a.Body.String() != b.Body.String() {
		t.Errorf("non-member %d %q vs missing %d %q", a.Code, a.Body.String(), b.Code, b.Body.String())
	}
}

func TestTripViewFailsWholeWhenMembersReadFails(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	hn.store.failListTripMembers = errBoom
	rec := hn.as(pOwner, req{method: "GET", path: viewURL(id)})
	wantPlainError(t, "members read failure", rec, 500, "internal")
	if strings.TrimSpace(rec.Body.String()) != `{"error":"internal"}` {
		t.Errorf("partial body %q", rec.Body.String())
	}
}

// listedRole is the role GET /api/trips shows who for the trip, or "" when the trip is not listed.
func listedRole(hn *harness, who string, id int64) string {
	rec := hn.as(who, req{method: "GET", path: "/api/trips"})
	var got tripResp
	decode(hn.t, rec.Body.String(), &got)
	for _, tr := range got.Trips {
		if tr.ID == id {
			return tr.Role
		}
	}
	return ""
}

func TestSharedTripReachesAndLeavesThePersonsList(t *testing.T) {
	hn := newHarness(t)
	id := seedFull(hn.store, "active", 1)
	if r := listedRole(hn, "guest@x.y", id); r != "" {
		t.Fatalf("before share: %q", r)
	}
	hn.as(pOwner, req{method: "POST", path: membersURL(id), body: `{"email":"guest@x.y"}`})
	if r := listedRole(hn, "guest@x.y", id); r != "viewer" {
		t.Errorf("default role %q, want viewer", r)
	}
	hn.as(pOwner, req{method: "POST", path: membersURL(id), body: `{"email":"ed@x.y","role":"editor"}`})
	if r := listedRole(hn, "ed@x.y", id); r != "editor" {
		t.Errorf("editor role %q", r)
	}
	hn.as(pOwner, req{method: "DELETE", path: membersURL(id), body: `{"email":"guest@x.y"}`})
	if r := listedRole(hn, "guest@x.y", id); r != "" {
		t.Errorf("after delete: %q", r)
	}
}

func TestMemberHandlersLogNoEmail(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	id := seedFull(hn.store, "active", 1)
	hn.as(pOwner, req{method: "POST", path: membersURL(id), body: `{"email":"secret@x.y","role":"editor"}`})
	hn.as(pOwner, req{method: "PUT", path: membersURL(id), body: `{"email":"secret@x.y","role":"viewer"}`})
	hn.as(pOwner, req{method: "DELETE", path: membersURL(id), body: `{"email":"secret@x.y"}`})
	hn.store.failListTripMembers = errBoom
	rec := hn.as(pOwner, req{method: "POST", path: membersURL(id), body: `{"email":"secret2@x.y"}`})
	wantPlainError(t, "store failure", rec, 500, "internal")
	out := hn.logs.String()
	for _, want := range []string{"member added", "member role changed", "member removed", "add member failed"} {
		if !strings.Contains(out, want) {
			t.Errorf("log lacks %q: %s", want, out)
		}
	}
	if strings.Contains(out, "secret") || strings.Contains(out, "@x.y") {
		t.Errorf("log contains an email: %s", out)
	}
}
