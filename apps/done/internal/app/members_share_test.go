package app

import (
	"encoding/json"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

type testMember struct {
	Email   string `json:"email"`
	Pending bool   `json:"pending"`
}

func membersURL(id int) string { return "/api/items/" + strconv.Itoa(id) + "/members" }

func postMember(hn *harness, id int, body, as string) *httptest.ResponseRecorder {
	hn.t.Helper()
	return hn.do(req{method: "POST", path: membersURL(id), body: body, json: true, header: map[string]string{"X-Test-Email": as}})
}

func decodeShareMembers(t *testing.T, rec *httptest.ResponseRecorder) []testMember {
	t.Helper()
	var out struct {
		Members []testMember `json:"members"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("bad json %q: %v", rec.Body.String(), err)
	}
	if out.Members == nil {
		t.Fatalf("members is not an array: %s", rec.Body.String())
	}
	return out.Members
}

// seedSharedItem stores item id with the viewer as its only member.
func seedSharedItem(hn *harness, id int64) {
	hn.store.seedItem(db.Item{ID: id, Name: "n", Emoji: "x", Mode: "check", TargetKind: "none", SharingMode: "each"})
	hn.store.seedItemMember(db.ItemMember{ItemID: id, Email: testEmail})
}

func TestListItemMembersShapeOrderAndPending(t *testing.T) {
	hn := newHarness(t)
	seedSharedItem(hn, 1)
	hn.store.seedMembers(testEmail, "bob@example.test")
	if rec := postMember(hn, 1, `{"email":"bob@example.test"}`, testEmail); rec.Code != 201 {
		t.Fatalf("add bob = %d %s", rec.Code, rec.Body.String())
	}
	if rec := postMember(hn, 1, `{"email":"carol@example.test"}`, testEmail); rec.Code != 201 {
		t.Fatalf("add carol = %d %s", rec.Code, rec.Body.String())
	}
	rec := hn.do(req{method: "GET", path: membersURL(1)})
	if rec.Code != 200 {
		t.Fatalf("list = %d %s", rec.Code, rec.Body.String())
	}
	got := decodeShareMembers(t, rec)
	want := []testMember{{testEmail, false}, {"bob@example.test", false}, {"carol@example.test", true}}
	if len(got) != len(want) {
		t.Fatalf("members = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("member %d = %v, want %v", i, got[i], want[i])
		}
	}
	if strings.Contains(rec.Body.String(), "joined") {
		t.Errorf("no timestamps expected: %s", rec.Body.String())
	}
}

func TestMembersRoutesNonMemberAndMissingAre404(t *testing.T) {
	hn := newHarness(t)
	seedSharedItem(hn, 1)
	for name, c := range map[string]struct {
		method string
		id     int
		as     string
	}{
		"get non-member":  {"GET", 1, otherEmail},
		"get missing":     {"GET", 9, testEmail},
		"post non-member": {"POST", 1, otherEmail},
		"post missing":    {"POST", 9, testEmail},
	} {
		rec := hn.do(req{method: c.method, path: membersURL(c.id), body: `{"email":"x@example.test"}`, json: true,
			header: map[string]string{"X-Test-Email": c.as}})
		if rec.Code != 404 || !strings.Contains(rec.Body.String(), "not_found") {
			t.Errorf("%s = %d %s", name, rec.Code, rec.Body.String())
		}
	}
	if n := len(hn.store.itemMembers); n != 1 {
		t.Errorf("membership rows = %d, want 1 (nothing written)", n)
	}
	if rec := hn.do(req{method: "GET", path: "/api/items/abc/members"}); rec.Code != 404 {
		t.Errorf("bad id = %d", rec.Code)
	}
}

func TestAddMemberCreatedThenIdempotent(t *testing.T) {
	hn := newHarness(t)
	seedSharedItem(hn, 1)
	rec := postMember(hn, 1, `{"email":"  Bob@Example.Test "}`, testEmail)
	if rec.Code != 201 {
		t.Fatalf("add = %d %s", rec.Code, rec.Body.String())
	}
	if got := decodeShareMembers(t, rec); len(got) != 2 || got[1] != (testMember{"bob@example.test", true}) {
		t.Fatalf("members = %v", got)
	}
	stored := false
	for _, m := range hn.store.itemMembers {
		stored = stored || m.Email == "bob@example.test"
	}
	if !stored {
		t.Fatal("the lower-cased email was not stored")
	}
	rec = postMember(hn, 1, `{"email":"bob@example.test"}`, testEmail)
	if rec.Code != 200 {
		t.Fatalf("re-add = %d %s", rec.Code, rec.Body.String())
	}
	if n := len(hn.store.itemMembers); n != 2 {
		t.Errorf("membership rows = %d, want 2", n)
	}
}

func TestAddMemberInvalidEmailsWriteNothing(t *testing.T) {
	hn := newHarness(t)
	seedSharedItem(hn, 1)
	long := strings.Repeat("a", 242) + "@example.test" // 255 bytes, one over the limit
	cases := map[string]struct{ body, field string }{
		"empty":         {`{"email":""}`, "email"},
		"blank":         {`{"email":"   "}`, "email"},
		"no at":         {`{"email":"bob.example.test"}`, "email"},
		"two at":        {`{"email":"a@b@example.test"}`, "email"},
		"no dot":        {`{"email":"bob@example"}`, "email"},
		"dot first":     {`{"email":"bob@.example"}`, "email"},
		"dot last":      {`{"email":"bob@example."}`, "email"},
		"empty local":   {`{"email":"@example.test"}`, "email"},
		"inner space":   {`{"email":"bo b@example.test"}`, "email"},
		"non-ascii":     {`{"email":"böb@example.test"}`, "email"},
		"too long":      {`{"email":"` + long + `"}`, "email"},
		"null":          {`{"email":null}`, "email"},
		"number":        {`{"email":5}`, "email"},
		"missing":       {`{}`, "email"},
		"unknown key":   {`{"email":"bob@example.test","zzz":1}`, "zzz"},
		"not an object": {`"bob@example.test"`, ""},
	}
	for name, c := range cases {
		rec := postMember(hn, 1, c.body, testEmail)
		if rec.Code != 400 || !strings.Contains(rec.Body.String(), `"invalid"`) {
			t.Errorf("%s = %d %s", name, rec.Code, rec.Body.String())
			continue
		}
		if c.field != "" && !strings.Contains(rec.Body.String(), `"field":"`+c.field+`"`) {
			t.Errorf("%s body %s, want field %s", name, rec.Body.String(), c.field)
		}
	}
	if n := len(hn.store.itemMembers); n != 1 {
		t.Errorf("membership rows = %d, want 1", n)
	}
}

func TestAddMemberEmailLengthBoundary(t *testing.T) {
	hn := newHarness(t)
	seedSharedItem(hn, 1)
	ok254 := strings.Repeat("a", 241) + "@example.test" // 254 bytes
	if rec := postMember(hn, 1, `{"email":"`+ok254+`"}`, testEmail); rec.Code != 201 {
		t.Fatalf("254 bytes = %d %s", rec.Code, rec.Body.String())
	}
}

func TestAddMemberCapCodes(t *testing.T) {
	hn := newHarness(t)
	seedSharedItem(hn, 1)
	for i := 1; i < maxMembersPerItem; i++ {
		hn.store.seedItemMember(db.ItemMember{ItemID: 1, Email: "m" + strconv.Itoa(i) + "@example.test"})
	}
	rec := postMember(hn, 1, `{"email":"extra@example.test"}`, testEmail)
	if rec.Code != 409 || !strings.Contains(rec.Body.String(), "member_limit") {
		t.Fatalf("21st = %d %s", rec.Code, rec.Body.String())
	}
	if rec := postMember(hn, 1, `{"email":"m1@example.test"}`, testEmail); rec.Code != 200 {
		t.Errorf("re-add at the cap = %d, want 200 (cap not checked)", rec.Code)
	}
	if n := len(hn.store.itemMembers); n != maxMembersPerItem {
		t.Errorf("rows = %d, want %d", n, maxMembersPerItem)
	}

	hn = newHarness(t)
	seedSharedItem(hn, 1)
	for i := 0; i < maxItemsPerPerson; i++ {
		hn.store.seedItemMember(db.ItemMember{ItemID: int64(100 + i), Email: "full@example.test"})
	}
	rec = postMember(hn, 1, `{"email":"full@example.test"}`, testEmail)
	if rec.Code != 409 || !strings.Contains(rec.Body.String(), "member_too_many_items") {
		t.Fatalf("too many items = %d %s", rec.Code, rec.Body.String())
	}
	if n := len(hn.store.itemMembers); n != 1+maxItemsPerPerson {
		t.Errorf("rows = %d, want nothing written", n)
	}
}

func TestAddMemberInsertFailureRollsBack(t *testing.T) {
	hn := newHarness(t)
	seedSharedItem(hn, 1)
	hn.store.failInsertItemMember = errBoom
	rec := postMember(hn, 1, `{"email":"bob@example.test"}`, testEmail)
	if rec.Code != 500 {
		t.Fatalf("status = %d %s", rec.Code, rec.Body.String())
	}
	if n := len(hn.store.itemMembers); n != 1 {
		t.Errorf("rows = %d, want 1", n)
	}
}

func TestAddMemberRateLimit(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	hn := newHarnessWith(t, func(s *Server) { s.Now = func() time.Time { return now } })
	seedSharedItem(hn, 1)
	for i := 0; i < memberSearchLimit; i++ {
		postMember(hn, 1, `{"email":"bob@example.test"}`, testEmail) // 201 once, then idempotent 200
	}
	before := len(hn.store.itemMembers)
	rec := postMember(hn, 1, `{"email":"carol@example.test"}`, testEmail)
	if rec.Code != 429 || !strings.Contains(rec.Body.String(), "rate_limited") {
		t.Fatalf("61st = %d %s", rec.Code, rec.Body.String())
	}
	if n, err := strconv.Atoi(rec.Header().Get("Retry-After")); err != nil || n < 1 {
		t.Errorf("Retry-After = %q", rec.Header().Get("Retry-After"))
	}
	if rec := postMember(hn, 1, `not json`, testEmail); rec.Code != 429 {
		t.Errorf("invalid body while limited = %d, want 429", rec.Code)
	}
	if len(hn.store.itemMembers) != before {
		t.Error("a refused request wrote")
	}
	hn.store.seedItem(db.Item{ID: 2, Name: "n", Emoji: "x", Mode: "check", TargetKind: "none", SharingMode: "each"})
	hn.store.seedItemMember(db.ItemMember{ItemID: 2, Email: otherEmail})
	if rec := postMember(hn, 2, `{"email":"carol@example.test"}`, otherEmail); rec.Code != 201 {
		t.Errorf("another viewer = %d", rec.Code)
	}
	if rec := hn.do(req{method: "GET", path: membersURL(1)}); rec.Code != 200 {
		t.Errorf("GET is not throttled = %d", rec.Code)
	}
}

func TestAddMemberSharesTheSearchBudget(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	hn := newHarnessWith(t, func(s *Server) { s.Now = func() time.Time { return now } })
	seedSharedItem(hn, 1)
	const searches = memberSearchLimit / 2
	for i := 0; i < searches; i++ {
		if rec := hn.do(req{method: "GET", path: "/api/members?q=ab"}); rec.Code != 200 {
			t.Fatalf("search %d = %d", i, rec.Code)
		}
	}
	for i := 0; i < memberSearchLimit-searches; i++ {
		if rec := postMember(hn, 1, `{"email":"bob@example.test"}`, testEmail); rec.Code == 429 {
			t.Fatalf("add %d = 429 before the shared budget was spent", i)
		}
	}
	if rec := postMember(hn, 1, `{"email":"bob@example.test"}`, testEmail); rec.Code != 429 {
		t.Fatalf("add after %d searches and %d adds = %d, want 429", searches, memberSearchLimit-searches, rec.Code)
	}
}

func TestMemberReadFailuresAre500AndRollBack(t *testing.T) {
	hn := newHarness(t)
	seedSharedItem(hn, 1)
	hn.store.failListItemMembers = errBoom
	wantBody(t, "list", hn.do(req{method: "GET", path: membersURL(1)}), 500, `{"error":"internal"}`)

	// The final re-read fails after the write, so the write must roll back.
	hn = newHarness(t)
	seedSharedItem(hn, 1)
	hn.store.failListItemMembers = errBoom
	wantBody(t, "add", postMember(hn, 1, `{"email":"bob@example.test"}`, testEmail), 500, `{"error":"internal"}`)
	if n := len(hn.store.itemMembers); n != 1 {
		t.Errorf("add re-read failure left %d rows, want 1", n)
	}

	hn = newHarness(t)
	seedLeavable(hn)
	hn.store.failListItemMembers = errBoom
	wantBody(t, "remove", hn.do(req{method: "DELETE", path: membersURL(1), json: true, body: `{"email":"` + otherEmail + `"}`}),
		500, `{"error":"internal"}`)
	if len(hn.store.itemMembers) != 2 || len(hn.store.logs) != 2 || len(hn.store.appliedOps) != 2 {
		t.Errorf("remove re-read failure left members %d logs %d ops %d, want 2 each",
			len(hn.store.itemMembers), len(hn.store.logs), len(hn.store.appliedOps))
	}

	for name, inject := range map[string]func(*fakeStore){
		"add count":  func(s *fakeStore) { s.failCountItemMembers = errBoom },
		"add member": func(s *fakeStore) { s.failIsItemMember = errBoom },
	} {
		hn = newHarness(t)
		seedSharedItem(hn, 1)
		inject(hn.store)
		wantBody(t, name, postMember(hn, 1, `{"email":"bob@example.test"}`, testEmail), 500, `{"error":"internal"}`)
		if n := len(hn.store.itemMembers); n != 1 {
			t.Errorf("%s left %d rows, want 1", name, n)
		}
	}
}

func TestNewWriteRoutesRejectCrossSite(t *testing.T) {
	routes := map[string]req{
		"post members":  {method: "POST", path: membersURL(1), body: `{"email":"bob@example.test"}`},
		"put sharing":   {method: "PUT", path: "/api/items/1/sharing", body: `{"sharing_mode":"each"}`},
		"delete item":   {method: "DELETE", path: "/api/items/1"},
		"delete member": {method: "DELETE", path: membersURL(1), body: `{"email":"bob@example.test"}`},
	}
	headers := map[string]map[string]string{
		"origin":     {"Origin": "https://evil.example"},
		"fetch site": {"Sec-Fetch-Site": "cross-site"},
	}
	for rname, r := range routes {
		for hname, h := range headers {
			hn := newHarness(t)
			seedSharedItem(hn, 1)
			r.json, r.header = true, h
			wantBody(t, rname+" "+hname, hn.do(r), 403, `{"error":"cross_site"}`)
			if len(hn.store.items) != 1 || len(hn.store.itemMembers) != 1 || hn.store.lockItemCalls != 0 {
				t.Errorf("%s %s reached the store", rname, hname)
			}
		}
	}
}

func TestAddMemberGuards(t *testing.T) {
	hn := newHarness(t)
	seedSharedItem(hn, 1)
	rec := hn.do(req{method: "POST", path: membersURL(1), body: `{"email":"bob@example.test"}`})
	if rec.Code != 415 {
		t.Errorf("no content type = %d, want 415", rec.Code)
	}
	rec = hn.do(req{method: "POST", path: membersURL(1), body: `{"email":"bob@example.test"}`, json: true,
		header: map[string]string{"Origin": "https://evil.example"}})
	if rec.Code != 403 {
		t.Errorf("foreign origin = %d, want 403", rec.Code)
	}
	if n := len(hn.store.itemMembers); n != 1 {
		t.Errorf("rows = %d, want 1", n)
	}
}
