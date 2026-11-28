package app

import (
	"encoding/json"
	"errors"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

const distinctQ = "zqxdistinct"

func searchAs(hn *harness, q, as string) *httptest.ResponseRecorder {
	hn.t.Helper()
	return hn.do(req{method: "GET", path: "/api/members?q=" + q, header: map[string]string{"X-Test-Email": as}})
}

func decodeMembers(t *testing.T, rec *httptest.ResponseRecorder) []string {
	t.Helper()
	if rec.Code != 200 {
		t.Fatalf("status = %d, body %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Members []string `json:"members"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("bad json %q: %v", rec.Body.String(), err)
	}
	return out.Members
}

func TestPrefixUpperEdges(t *testing.T) {
	for in, want := range map[string]string{"ab": "ac", "a~": "a\x7f", "zz": "z{", "a_": "a`", "a%": "a&", `a\`: "a]"} {
		if got := prefixUpper(in); got != want {
			t.Errorf("prefixUpper(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestNormalizeMemberPrefix(t *testing.T) {
	long64 := strings.Repeat("a", 64)
	cases := []struct {
		in   string
		want string
		ok   bool
	}{
		{"AB", "ab", true}, {"  Ab ", "ab", true}, {"a", "", false}, {"", "", false},
		{long64, long64, true}, {long64 + "a", "", false}, {"a b", "", false}, {"aé", "", false},
		{"a\x7f", "", false}, {"a~", "a~", true},
		{"Kb", "", false}, // the Kelvin sign lowercases to ASCII k but is rejected
	}
	for _, c := range cases {
		got, ok := normalizeMemberPrefix(c.in)
		if got != c.want || ok != c.ok {
			t.Errorf("normalizeMemberPrefix(%q) = %q,%v want %q,%v", c.in, got, ok, c.want, c.ok)
		}
	}
}

func TestSearchMembersBasics(t *testing.T) {
	hn := newHarness(t)
	hn.store.seedMembers("ab@x.test", "abc@x.test", "a_b@x.test", "a%b@x.test", `a\b@x.test`, testEmail, "zz@x.test")
	rec := searchAs(hn, "ab", testEmail)
	if got := decodeMembers(t, rec); !reflect.DeepEqual(got, []string{"ab@x.test", "abc@x.test"}) {
		t.Errorf("ab = %v", got)
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Errorf("Cache-Control = %q", cc)
	}
	for q, want := range map[string]string{"a_": "a_b@x.test", "a%25": "a%b@x.test", "a%5C": `a\b@x.test`} {
		if got := decodeMembers(t, searchAs(hn, q, testEmail)); !reflect.DeepEqual(got, []string{want}) {
			t.Errorf("q=%s = %v, want [%s]", q, got, want)
		}
	}
}

func TestSearchMembersEmptyIsArrayNotNull(t *testing.T) {
	hn := newHarness(t)
	rec := searchAs(hn, "nomatch", testEmail)
	if body := strings.TrimSpace(rec.Body.String()); body != `{"members":[]}` {
		t.Errorf("body = %s", body)
	}
}

func TestSearchMembersExcludesViewerCaseInsensitively(t *testing.T) {
	hn := newHarness(t)
	hn.store.seedMembers("user@example.test", "usera@example.test")
	got := decodeMembers(t, searchAs(hn, "user", "User@Example.TEST"))
	if !reflect.DeepEqual(got, []string{"usera@example.test"}) {
		t.Errorf("got %v", got)
	}
}

func TestSearchMembersByteOrderAndCap(t *testing.T) {
	hn := newHarness(t)
	hn.store.seedMembers("mma@x.test", "mm_@x.test", `mm\@x.test`, "mm%@x.test",
		"mm1@x.test", "mm2@x.test", "mm3@x.test", "mm4@x.test", "mm5@x.test", "mm6@x.test", "mm7@x.test", "mm8@x.test", "mm9@x.test", "mm0@x.test")
	got := decodeMembers(t, searchAs(hn, "mm", testEmail))
	// byte order: % 0x25, digits 0x30-0x39; the cap cuts the rest
	want := []string{"mm%@x.test", "mm0@x.test", "mm1@x.test", "mm2@x.test", "mm3@x.test", "mm4@x.test", "mm5@x.test", "mm6@x.test"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
	if len(got) > maxMemberSuggestions {
		t.Errorf("cap exceeded: %d", len(got))
	}
}

func TestSearchMembersInvalidQIssuesNoQuery(t *testing.T) {
	hn := newHarness(t)
	hn.store.seedMembers("ab@x.test")
	for _, q := range []string{"", "a", "a%20b", "%C3%A9%C3%A9", strings.Repeat("a", 65), "%20%20a"} {
		rec := searchAs(hn, q, testEmail)
		if body := strings.TrimSpace(rec.Body.String()); rec.Code != 200 || body != `{"members":[]}` {
			t.Errorf("q=%q: %d %s", q, rec.Code, body)
		}
	}
	if n := hn.store.searchCalls(); n != 0 {
		t.Errorf("store searched %d times for invalid q", n)
	}
}

func TestSearchMembersRateLimit(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	hn := newHarnessWith(t, func(s *Server) { s.Now = func() time.Time { return now } })
	for i := 0; i < memberSearchLimit; i++ {
		q := "ab"
		if i%2 == 1 {
			q = "x" // invalid q still consumes budget
		}
		if rec := searchAs(hn, q, testEmail); rec.Code != 200 {
			t.Fatalf("request %d = %d", i+1, rec.Code)
		}
	}
	rec := searchAs(hn, "ab", strings.ToUpper(testEmail)) // a case variant shares the budget
	if rec.Code != 429 || !strings.Contains(rec.Body.String(), "rate_limited") {
		t.Fatalf("61st = %d %s", rec.Code, rec.Body.String())
	}
	if n, err := strconv.Atoi(rec.Header().Get("Retry-After")); err != nil || n < 1 {
		t.Errorf("Retry-After = %q", rec.Header().Get("Retry-After"))
	}
	if rec := searchAs(hn, "ab", "other@example.test"); rec.Code != 200 {
		t.Errorf("another viewer = %d", rec.Code)
	}
	now = now.Add(memberSearchWindow + time.Second)
	if rec := searchAs(hn, "ab", testEmail); rec.Code != 200 {
		t.Errorf("after the window = %d", rec.Code)
	}
}

func TestSearchMembersBlankIdentityIs401AndRecordsNothing(t *testing.T) {
	for _, as := range []string{"", "   "} {
		hn := newHarness(t)
		if rec := searchAs(hn, "ab", as); rec.Code != 401 {
			t.Errorf("identity %q: status = %d", as, rec.Code)
		}
		hn.store.mu.Lock()
		calls := hn.store.recordMemberCalls
		hn.store.mu.Unlock()
		if calls != 0 {
			t.Errorf("identity %q: recordMemberCalls = %d, want 0", as, calls)
		}
	}
}

func TestRecordMemberOnEveryAuthenticatedRequest(t *testing.T) {
	hn := newHarness(t)
	for i := 0; i < 5; i++ {
		if rec := hn.do(req{method: "GET", path: "/api/me", header: map[string]string{"X-Test-Email": "  Mixed@Case.Test "}}); rec.Code != 200 {
			t.Fatalf("me = %d", rec.Code)
		}
	}
	if got := hn.store.memberRows(); !reflect.DeepEqual(got, []string{"mixed@case.test"}) {
		t.Errorf("rows = %v", got)
	}
}

func TestRecordMemberOn404And405AndUnauthenticated(t *testing.T) {
	hn := newHarness(t)
	if rec := hn.do(req{method: "GET", path: "/api/nope"}); rec.Code != 404 {
		t.Fatalf("unknown = %d", rec.Code)
	}
	if got := hn.store.memberRows(); !reflect.DeepEqual(got, []string{testEmail}) {
		t.Errorf("after 404 rows = %v", got)
	}
	hn2 := newHarness(t)
	if rec := hn2.do(req{method: "DELETE", path: "/api/items"}); rec.Code != 405 {
		t.Fatalf("method = %d", rec.Code)
	}
	if got := hn2.store.memberRows(); !reflect.DeepEqual(got, []string{testEmail}) {
		t.Errorf("after 405 rows = %v", got)
	}
	hn3 := newHarness(t)
	hn3.do(req{method: "GET", path: "/api/members?q=ab", noAuth: true})
	if got := hn3.store.memberRows(); len(got) != 0 {
		t.Errorf("unauthenticated recorded %v", got)
	}
}

func TestRecordMemberOnRateLimitedRequest(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	hn := newHarnessWith(t, func(s *Server) { s.Now = func() time.Time { return now } })
	for i := 0; i < memberSearchLimit; i++ {
		searchAs(hn, "ab", testEmail)
	}
	hn.store.mu.Lock()
	hn.store.members = map[string]bool{}
	hn.store.mu.Unlock()
	if rec := searchAs(hn, "ab", testEmail); rec.Code != 429 {
		t.Fatalf("status = %d", rec.Code)
	}
	if got := hn.store.memberRows(); !reflect.DeepEqual(got, []string{testEmail}) {
		t.Errorf("rows after 429 = %v", got)
	}
}

func TestRecordMemberFailureDoesNotFailRequestAndLogsNoEmail(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	hn.store.failRecordMember = errors.New("raw-record-error")
	if rec := hn.do(req{method: "GET", path: "/api/me"}); rec.Code != 200 {
		t.Fatalf("me = %d", rec.Code)
	}
	logs := hn.logs.String()
	if n := strings.Count(logs, "level=ERROR"); n != 1 {
		t.Errorf("error lines = %d in %q", n, logs)
	}
	if strings.Contains(logs, testEmail) || strings.Contains(logs, "raw-record-error") {
		t.Errorf("log leaks: %q", logs)
	}
}

func TestSearchMembersStoreFailure(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	hn.store.failSearchMembers = errors.New("raw-search-error")
	rec := searchAs(hn, distinctQ, testEmail)
	if rec.Code != 500 || !strings.Contains(rec.Body.String(), "internal") {
		t.Fatalf("= %d %s", rec.Code, rec.Body.String())
	}
	logs := hn.logs.String()
	for _, bad := range []string{distinctQ, testEmail, "raw-search-error"} {
		if strings.Contains(logs, bad) {
			t.Errorf("log contains %q: %s", bad, logs)
		}
	}
	if !strings.Contains(logs, "level=ERROR") {
		t.Errorf("no error logged: %s", logs)
	}
}

func TestSearchMembersRequestLogOmitsQuery(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	hn.store.seedMembers(distinctQ + "@x.test")
	if got := decodeMembers(t, searchAs(hn, distinctQ, testEmail)); len(got) != 1 {
		t.Fatalf("got %v", got)
	}
	logs := hn.logs.String()
	if logs == "" {
		t.Fatal("log is empty")
	}
	if strings.Contains(logs, distinctQ) {
		t.Errorf("log contains the query: %s", logs)
	}
}
