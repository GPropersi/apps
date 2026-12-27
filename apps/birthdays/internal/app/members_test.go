package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

const distinctQ = "zqxdistinct"

func searchAs(hn *harness, as string, birthday int64, q string) *httptest.ResponseRecorder {
	hn.t.Helper()
	return hn.as(as, "GET", fmt.Sprintf("/api/members?q=%s&birthday=%d", q, birthday), "")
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

func TestSearchMembersExcludesViewerAndSharedAndIsLiteral(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.store.seedUsers("ab@x.test", "abc@x.test", "a_b@x.test", "a%b@x.test", `a\b@x.test`, "aa-shared@x.test", "zz@x.test")
	hn.share(alice, b.ID, "aa-shared@x.test")
	hn.share(alice, b.ID, "notsignedin@x.test") // shared by email only: never a user row, never suggested
	rec := searchAs(hn, alice, b.ID, "a")
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"members":[]}` {
		t.Fatalf("one char q = %d %s", rec.Code, rec.Body.String())
	}
	rec = searchAs(hn, alice, b.ID, "AB")
	if got := decodeMembers(t, rec); !reflect.DeepEqual(got, []string{"ab@x.test", "abc@x.test"}) {
		t.Errorf("ab = %v", got)
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Errorf("Cache-Control = %q", cc)
	}
	for q, want := range map[string]string{"a_": "a_b@x.test", "a%25": "a%b@x.test", "a%5C": `a\b@x.test`} {
		if got := decodeMembers(t, searchAs(hn, alice, b.ID, q)); !reflect.DeepEqual(got, []string{want}) {
			t.Errorf("q=%s = %v, want [%s]", q, got, want)
		}
	}
	if got := decodeMembers(t, searchAs(hn, alice, b.ID, "aa")); len(got) != 0 {
		t.Errorf("a shared person or the viewer was suggested: %v", got)
	}
	if got := decodeMembers(t, searchAs(hn, alice, b.ID, "al")); len(got) != 0 {
		t.Errorf("the viewer was suggested: %v", got)
	}
	if got := decodeMembers(t, searchAs(hn, alice, b.ID, "no")); len(got) != 0 {
		t.Errorf("a not-signed-in person was suggested: %v", got)
	}
	// typing a full email for someone who has not signed in still shares
	hn.wantStatus(hn.as(alice, "POST", fmt.Sprintf("/api/birthdays/%d/shares", b.ID), `{"email":"later@x.test"}`), 201, "")
}

func TestSearchMembersByteOrderAndCap(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.store.seedUsers("mma@x.test", "mm_@x.test", `mm\@x.test`, "mm%@x.test",
		"mm1@x.test", "mm2@x.test", "mm3@x.test", "mm4@x.test", "mm5@x.test", "mm6@x.test", "mm7@x.test", "mm8@x.test", "mm9@x.test", "mm0@x.test")
	got := decodeMembers(t, searchAs(hn, alice, b.ID, "mm"))
	want := []string{"mm%@x.test", "mm0@x.test", "mm1@x.test", "mm2@x.test", "mm3@x.test", "mm4@x.test", "mm5@x.test", "mm6@x.test"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

func TestSearchMembersEmptyIsArrayNotNull(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	if body := strings.TrimSpace(searchAs(hn, alice, b.ID, "nomatch").Body.String()); body != `{"members":[]}` {
		t.Errorf("body = %s", body)
	}
}

func TestSearchMembersInvalidQIssuesNoQuery(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.store.seedUsers("ab@x.test")
	for _, q := range []string{"", "a", "a%20b", "%C3%A9%C3%A9", strings.Repeat("a", 65), "%20%20a"} {
		rec := searchAs(hn, alice, b.ID, q)
		if body := strings.TrimSpace(rec.Body.String()); rec.Code != 200 || body != `{"members":[]}` {
			t.Errorf("q=%q: %d %s", q, rec.Code, body)
		}
	}
	if n := hn.store.searchCalls(); n != 0 {
		t.Errorf("store searched %d times for invalid q", n)
	}
}

func TestSearchMembersOwnershipAndBirthdayParam(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.share(alice, b.ID, bob)
	hn.wantStatus(searchAs(hn, bob, b.ID, "ab"), 403, "not_owner")
	hn.wantStatus(searchAs(hn, carol, b.ID, "ab"), 404, "not_found") // cannot see it at all
	hn.wantStatus(searchAs(hn, alice, 9999, "ab"), 404, "not_found")
	hn.wantStatus(hn.as(alice, "GET", "/api/members?q=ab", ""), 404, "not_found")
	hn.wantStatus(hn.as(alice, "GET", "/api/members?q=ab&birthday=x", ""), 404, "not_found")
	if n := hn.store.searchCalls(); n != 0 {
		t.Errorf("a refused request searched %d times", n)
	}
}

func TestSearchMembersOwnershipFailuresConsumeNoBudget(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	hn := newHarness(t)
	hn.srv.Now = func() time.Time { return now }
	b := hn.create(alice, sam)
	hn.share(alice, b.ID, bob)
	for i := 0; i < memberSearchLimit+1; i++ {
		if rec := searchAs(hn, bob, b.ID, "ab"); rec.Code != 403 {
			t.Fatalf("non-owner request %d = %d", i+1, rec.Code)
		}
		if rec := searchAs(hn, bob, 9999, "ab"); rec.Code != 404 {
			t.Fatalf("missing request %d = %d", i+1, rec.Code)
		}
	}
	bobOwn := hn.create(bob, sam)
	if rec := searchAs(hn, bob, bobOwn.ID, "ab"); rec.Code != 200 {
		t.Fatalf("a valid owner search after the failures = %d", rec.Code)
	}
}

func TestSearchMembersRateLimit(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	hn := newHarness(t)
	hn.srv.Now = func() time.Time { return now }
	b := hn.create(alice, sam)
	bobB := hn.create(bob, sam)
	for i := 0; i < memberSearchLimit; i++ {
		q := "ab"
		if i%2 == 1 {
			q = "x" // invalid q still consumes budget
		}
		if rec := searchAs(hn, alice, b.ID, q); rec.Code != 200 {
			t.Fatalf("request %d = %d", i+1, rec.Code)
		}
	}
	rec := searchAs(hn, strings.ToUpper(alice), b.ID, "ab") // a case variant shares the budget
	if rec.Code != 429 || !strings.Contains(rec.Body.String(), "rate_limited") {
		t.Fatalf("61st = %d %s", rec.Code, rec.Body.String())
	}
	if n, err := strconv.Atoi(rec.Header().Get("Retry-After")); err != nil || n < 1 {
		t.Errorf("Retry-After = %q", rec.Header().Get("Retry-After"))
	}
	if rec := searchAs(hn, bob, bobB.ID, "ab"); rec.Code != 200 {
		t.Errorf("another viewer = %d", rec.Code)
	}
	now = now.Add(memberSearchWindow + time.Second)
	if rec := searchAs(hn, alice, b.ID, "ab"); rec.Code != 200 {
		t.Errorf("after the window = %d", rec.Code)
	}
}

func TestSearchMembersStoreFailure(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.store.failSearchUsers = errors.New("raw-search-error")
	rec := searchAs(hn, alice, b.ID, distinctQ)
	if rec.Code != 500 || !strings.Contains(rec.Body.String(), "internal") {
		t.Fatalf("= %d %s", rec.Code, rec.Body.String())
	}
	logs := hn.logs.String()
	for _, bad := range []string{distinctQ, alice, "raw-search-error"} {
		if strings.Contains(logs, bad) {
			t.Errorf("log contains %q: %s", bad, logs)
		}
	}
	if !strings.Contains(logs, "level=ERROR") {
		t.Errorf("no error logged: %s", logs)
	}
}

func TestSearchMembersRequestLogOmitsQuery(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.store.seedUsers(distinctQ + "@x.test")
	if got := decodeMembers(t, searchAs(hn, alice, b.ID, distinctQ)); len(got) != 1 {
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

func recipientsAs(hn *harness, as, q string) *httptest.ResponseRecorder {
	hn.t.Helper()
	return hn.as(as, "GET", "/api/members/recipients?q="+q, "")
}

func TestSearchRecipientsExcludesOnlyViewerAndIsLiteral(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.store.seedUsers("ab@x.test", "abc@x.test", "a_b@x.test", "a%b@x.test", `a\b@x.test`, "aa-shared@x.test", "zz@x.test")
	hn.share(alice, b.ID, "aa-shared@x.test") // already shared: still suggested
	if got := decodeMembers(t, recipientsAs(hn, alice, "AB")); !reflect.DeepEqual(got, []string{"ab@x.test", "abc@x.test"}) {
		t.Errorf("ab = %v", got)
	}
	if cc := recipientsAs(hn, alice, "ab").Header().Get("Cache-Control"); cc != "no-store" {
		t.Errorf("Cache-Control = %q", cc)
	}
	for q, want := range map[string]string{"a_": "a_b@x.test", "a%25": "a%b@x.test", "a%5C": `a\b@x.test`} {
		if got := decodeMembers(t, recipientsAs(hn, alice, q)); !reflect.DeepEqual(got, []string{want}) {
			t.Errorf("q=%s = %v, want [%s]", q, got, want)
		}
	}
	if got := decodeMembers(t, recipientsAs(hn, alice, "aa")); !reflect.DeepEqual(got, []string{"aa-shared@x.test"}) {
		t.Errorf("a person already shared with was excluded: %v", got)
	}
	if got := decodeMembers(t, recipientsAs(hn, alice, "al")); len(got) != 0 {
		t.Errorf("the viewer was suggested: %v", got)
	}
}

func TestSearchRecipientsLinkedPersonNotExcluded(t *testing.T) {
	hn := newHarness(t)
	a := hn.viewerOf(alice)
	hn.viewerOf(bob)
	d := hn.create(alice, sam)
	hn.send(a, sendBody(bob, true, d.ID))
	if got := decodeMembers(t, recipientsAs(hn, alice, "bo")); !reflect.DeepEqual(got, []string{bob}) {
		t.Errorf("a linked or sent-to person was excluded: %v", got)
	}
}

func TestSearchRecipientsByteOrderAndCap(t *testing.T) {
	hn := newHarness(t)
	hn.create(alice, sam)
	hn.store.seedUsers("mma@x.test", "mm_@x.test", `mm\@x.test`, "mm%@x.test",
		"mm1@x.test", "mm2@x.test", "mm3@x.test", "mm4@x.test", "mm5@x.test", "mm6@x.test", "mm7@x.test", "mm8@x.test", "mm9@x.test", "mm0@x.test")
	got := decodeMembers(t, recipientsAs(hn, alice, "mm"))
	want := []string{"mm%@x.test", "mm0@x.test", "mm1@x.test", "mm2@x.test", "mm3@x.test", "mm4@x.test", "mm5@x.test", "mm6@x.test"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

func TestSearchRecipientsEmptyIsArrayNotNull(t *testing.T) {
	hn := newHarness(t)
	hn.create(alice, sam)
	if body := strings.TrimSpace(recipientsAs(hn, alice, "nomatch").Body.String()); body != `{"members":[]}` {
		t.Errorf("body = %s", body)
	}
}

func TestSearchRecipientsInvalidQIssuesNoQueryButSpendsBudget(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	hn := newHarness(t)
	hn.srv.Now = func() time.Time { return now }
	hn.create(alice, sam)
	hn.store.seedUsers("ab@x.test")
	invalid := []string{"", "a", "a%20b", "%C3%A9%C3%A9", strings.Repeat("a", 65), "%20%20a"}
	for i := 0; i < memberSearchLimit; i++ {
		rec := recipientsAs(hn, alice, invalid[i%len(invalid)])
		if body := strings.TrimSpace(rec.Body.String()); rec.Code != 200 || body != `{"members":[]}` {
			t.Fatalf("call %d: %d %s", i+1, rec.Code, body)
		}
	}
	if n := hn.store.recipientSearchCalls(); n != 0 {
		t.Errorf("store searched %d times for invalid q", n)
	}
	if rec := recipientsAs(hn, alice, "ab"); rec.Code != 429 {
		t.Errorf("61st call = %d, want 429 (invalid q must spend budget)", rec.Code)
	}
}

func TestSearchRecipientsOwnsNoDateIs404WithoutBudget(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	hn := newHarness(t)
	hn.srv.Now = func() time.Time { return now }
	hn.store.seedUsers("ab@x.test")
	for i := 0; i < memberSearchLimit+1; i++ {
		hn.wantStatus(recipientsAs(hn, alice, "ab"), 404, "not_found")
	}
	if n := hn.store.recipientSearchCalls(); n != 0 {
		t.Errorf("a refused request searched %d times", n)
	}
	hn.create(alice, sam)
	if got := decodeMembers(t, recipientsAs(hn, alice, "ab")); !reflect.DeepEqual(got, []string{"ab@x.test"}) {
		t.Errorf("after creating a date = %v", got)
	}
}

func TestSearchRecipientsRateLimit(t *testing.T) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	hn := newHarness(t)
	hn.srv.Now = func() time.Time { return now }
	hn.create(alice, sam)
	hn.create(bob, sam)
	for i := 0; i < memberSearchLimit; i++ {
		if rec := recipientsAs(hn, alice, "ab"); rec.Code != 200 {
			t.Fatalf("request %d = %d", i+1, rec.Code)
		}
	}
	rec := recipientsAs(hn, alice, "ab")
	if rec.Code != 429 || !strings.Contains(rec.Body.String(), "rate_limited") {
		t.Fatalf("61st = %d %s", rec.Code, rec.Body.String())
	}
	if n, err := strconv.Atoi(rec.Header().Get("Retry-After")); err != nil || n < 1 {
		t.Errorf("Retry-After = %q", rec.Header().Get("Retry-After"))
	}
	if rec := recipientsAs(hn, bob, "ab"); rec.Code != 200 {
		t.Errorf("another viewer = %d", rec.Code)
	}
	now = now.Add(memberSearchWindow + time.Second)
	if rec := recipientsAs(hn, alice, "ab"); rec.Code != 200 {
		t.Errorf("after the window = %d", rec.Code)
	}
}

func TestSearchRecipientsStoreFailureAndRequestLog(t *testing.T) {
	hn := newHarness(t)
	hn.create(alice, sam)
	hn.store.failSearchRecipients = errors.New("raw-search-error")
	rec := recipientsAs(hn, alice, distinctQ)
	if rec.Code != 500 || !strings.Contains(rec.Body.String(), "internal") {
		t.Fatalf("= %d %s", rec.Code, rec.Body.String())
	}
	logs := hn.logs.String()
	for _, bad := range []string{distinctQ, alice, "raw-search-error"} {
		if strings.Contains(logs, bad) {
			t.Errorf("log contains %q: %s", bad, logs)
		}
	}
	if !strings.Contains(logs, "level=ERROR") || !strings.Contains(logs, "search recipients failed") {
		t.Errorf("no error logged: %s", logs)
	}
	hn.store.failSearchRecipients = nil
	hn.store.seedUsers(distinctQ + "@x.test")
	if got := decodeMembers(t, recipientsAs(hn, alice, distinctQ)); len(got) != 1 {
		t.Fatalf("got %v", got)
	}
	if strings.Contains(hn.logs.String(), distinctQ) {
		t.Errorf("request log contains the query: %s", hn.logs.String())
	}
}
