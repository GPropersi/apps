package app

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/platform"
)

var hxHeader = map[string]string{"HX-Request": "true"}

func TestMemberSearchInvalidQueriesIssueNoStoreQuery(t *testing.T) {
	hn := newHarness(t)
	hn.store.seedMembers("alice@example.test")
	for name, q := range map[string]string{
		"too long":   strings.Repeat("a", 65),
		"non-ASCII":  "%C3%A9x",
		"space":      "a%20b",
		"control":    "a%01b",
		"tab":        "a%09b",
		"delete":     "a%7Fb",
		"one byte":   "a",
		"all spaces": "%20%20%20",
	} {
		rec := hn.do(req{method: "GET", path: "/members?q=" + q})
		if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != "" {
			t.Errorf("%s: = %d %q, want an empty 200 fragment", name, rec.Code, rec.Body.String())
		}
	}
	if hn.store.searchCalls() != 0 {
		t.Fatalf("an invalid q reached the store (%d queries)", hn.store.searchCalls())
	}
}

func TestMembersNeedAnIdentity(t *testing.T) {
	hn := newHarness(t)
	for name, r := range map[string]req{
		"no identity":    {method: "GET", path: "/members?q=al", noAuth: true},
		"blank identity": {method: "GET", path: "/members?q=al", header: map[string]string{"X-Test-Email": " "}},
	} {
		if rec := hn.do(r); rec.Code != 401 {
			t.Errorf("%s: GET /members = %d, want 401", name, rec.Code)
		}
	}
	if rec := hn.do(req{method: "POST", path: "/tasks", noAuth: true, header: formHeaders(nil)}); rec.Code != 401 {
		t.Errorf("POST /tasks without identity = %d, want 401", rec.Code)
	}
	if hn.store.searchCalls() != 0 || len(hn.queue.calls) != 0 {
		t.Fatal("an unidentified request had an effect")
	}
}

func TestMemberSearchOrderCapAndViewerExclusion(t *testing.T) {
	hn := newHarness(t)
	for i := 9; i >= 0; i-- { // seeded out of order
		hn.store.seedMembers(fmt.Sprintf("u%02d@example.test", i))
	}
	body := hn.do(req{method: "GET", path: "/members?q=u0"}).Body.String()
	if n := strings.Count(body, "<option"); n != maxMemberSuggestions {
		t.Fatalf("%d options, want the cap of %d: %s", n, maxMemberSuggestions, body)
	}
	if !strings.Contains(body, "u00@") || !strings.Contains(body, "u07@") || strings.Contains(body, "u08@") || strings.Index(body, "u00@") > strings.Index(body, "u01@") {
		t.Errorf("not the first 8 in byte order: %s", body)
	}
	// The viewer is excluded whatever the case of the identity header.
	hn.store.seedMembers("me@example.test", "mel@example.test")
	body = hn.do(req{method: "GET", path: "/members?q=me", header: map[string]string{"X-Test-Email": "Me@Example.Test"}}).Body.String()
	if strings.Contains(body, `"me@example.test"`) || !strings.Contains(body, "mel@example.test") {
		t.Errorf("mixed-case viewer not excluded: %s", body)
	}
}

func TestMemberSearchEscapesQuotesAndAmpersands(t *testing.T) {
	hn := newHarness(t)
	hn.store.seedMembers(`a"b&c@example.test`)
	body := hn.do(req{method: "GET", path: "/members?q=a%22"}).Body.String()
	if strings.Contains(body, `a"b`) || strings.Contains(body, "b&c") || !strings.Contains(body, "&amp;") {
		t.Errorf(`a stored " or & is not escaped: %s`, body)
	}
}

func TestMemberRateLimitRetryAfterIsWholeSecondsAndHXLeaksNoRetarget(t *testing.T) {
	hn := newHarness(t)
	for i := 0; i < memberSearchLimit; i++ {
		hn.do(req{method: "GET", path: "/members?q=al"})
	}
	rec := hn.do(req{method: "GET", path: "/members?q=al", header: hxHeader})
	secs, err := strconv.Atoi(rec.Header().Get("Retry-After"))
	if rec.Code != 429 || err != nil || secs < 1 {
		t.Fatalf("429 = %d, Retry-After %q", rec.Code, rec.Header().Get("Retry-After"))
	}
	if rec.Header().Get("HX-Retarget") != "" || rec.Header().Get("HX-Reswap") != "" || rec.Header().Get("X-App-Fragment") != "1" {
		t.Errorf("an HX 429 carries retarget headers: %v", rec.Header())
	}
}

func TestMemberRequestLogOmitsTheQuery(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	hn.do(req{method: "GET", path: "/members?q=secretprefix"})
	logs := hn.logs.String()
	if !strings.Contains(logs, "/members") || strings.Contains(logs, "secretprefix") {
		t.Errorf("request log = %s", logs)
	}
}

func TestMemberAndTaskErrorResponsesCarrySecurityHeaders(t *testing.T) {
	check := func(name string, header http.Header, code, want int) {
		t.Helper()
		if code != want {
			t.Errorf("%s = %d, want %d", name, code, want)
		}
		for key, v := range map[string]string{"Content-Security-Policy": cspValue, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin"} {
			if got := header.Values(key); len(got) != 1 || got[0] != v {
				t.Errorf("%s: %s = %v", name, key, got)
			}
		}
	}
	limited := newHarness(t)
	for i := 0; i < memberSearchLimit; i++ {
		limited.do(req{method: "GET", path: "/members?q=al"})
	}
	rec := limited.do(req{method: "GET", path: "/members?q=al"})
	check("429 members", rec.Header(), rec.Code, 429)

	failing := newHarness(t)
	failing.store.failSearchMembers = errBoom
	rec = failing.do(req{method: "GET", path: "/members?q=al"})
	check("500 members", rec.Header(), rec.Code, 500)

	full := newHarness(t)
	full.queue.err = platform.ErrQueueFull
	rec = full.do(taskPost(true))
	check("429 task", rec.Header(), rec.Code, 429)

	down := newHarness(t)
	down.queue.err = errBoom
	rec = down.do(taskPost(false))
	check("500 task page", rec.Header(), rec.Code, 500)
}

func TestQueueFullIsLogged(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	hn.queue.err = platform.ErrQueueFull
	hn.do(taskPost(true))
	if logs := hn.logs.String(); !strings.Contains(logs, "queue full") || !strings.Contains(logs, "add-note") {
		t.Errorf("a full queue is not logged: %q", logs)
	}
}
