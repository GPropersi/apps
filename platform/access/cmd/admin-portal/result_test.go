package main

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

var testKey = []byte("0123456789abcdef0123456789abcdef")

func TestResultRoundTrip(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	in := result{Code: codeAdded, Email: "Dave@Example.test", Count: 6}
	got, ok := readResult(testKey, signResult(testKey, in, now), now.Add(time.Minute))
	if !ok || got.Code != codeAdded || got.Email != "dave@example.test" || got.Count != 6 {
		t.Fatalf("round trip: %+v %v", got, ok)
	}
	if got, ok := readResult(testKey, signResult(testKey, result{Code: codeStale}, now), now); !ok || got.Email != "" {
		t.Fatalf("empty email: %+v %v", got, ok)
	}
}

func TestResultRejections(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	good := signResult(testKey, result{Code: codeRemoved, Email: "bob@example.test", Count: 3}, now)
	if _, ok := readResult(testKey, good, now); !ok {
		t.Fatal("good token rejected")
	}
	payload, mac, _ := strings.Cut(good, ".")
	other := signResult(testKey, result{Code: codeAdded, Email: "bob@example.test", Count: 3}, now)
	otherPayload, _, _ := strings.Cut(other, ".")
	wrongKey := []byte("fedcba9876543210fedcba9876543210")
	cases := map[string]struct {
		token string
		key   []byte
		at    time.Time
	}{
		"tampered payload":    {otherPayload + "." + mac, testKey, now},
		"tampered mac":        {payload + "." + mac[:len(mac)-2] + "AA", testKey, now},
		"wrong key":           {good, wrongKey, now},
		"empty key":           {signResult(nil, result{Code: codeAdded}, now), nil, now},
		"expired":             {good, testKey, now.Add(resultTTL + time.Second)},
		"future beyond skew":  {good, testKey, now.Add(-resultSkew - time.Second)},
		"unknown code":        {signResult(testKey, result{Code: "bogus"}, now), testKey, now},
		"empty code":          {signResult(testKey, result{}, now), testKey, now},
		"bad email":           {signResult(testKey, result{Code: codeAdded, Email: "not an email"}, now), testKey, now},
		"negative count":      {signResult(testKey, result{Code: codeAdded, Email: "a@example.test", Count: -1}, now), testKey, now},
		"malformed no dot":    {"abc", testKey, now},
		"malformed empty":     {"", testKey, now},
		"malformed base64":    {"!!!." + mac, testKey, now},
		"only a dot":          {".", testKey, now},
		"extra payload field": {signResult(testKey, result{Code: codeAdded, Email: "a@example.test\nx"}, now), testKey, now},
	}
	for name, c := range cases {
		if _, ok := readResult(c.key, c.token, c.at); ok {
			t.Errorf("%s accepted", name)
		}
	}
	// Just inside the limits still passes.
	if _, ok := readResult(testKey, good, now.Add(resultTTL)); !ok {
		t.Error("token at exactly the TTL rejected")
	}
	if _, ok := readResult(testKey, good, now.Add(-resultSkew)); !ok {
		t.Error("token exactly at the skew limit rejected")
	}
}

func TestNewResultKey(t *testing.T) {
	a, err := newResultKey()
	if err != nil || len(a) != resultKeyLen {
		t.Fatalf("key: %d %v", len(a), err)
	}
	if b, _ := newResultKey(); string(a) == string(b) {
		t.Fatal("two keys equal")
	}
}

func TestClearsRPartition(t *testing.T) {
	if len(clearCodes) != 17 || len(keepCodes) != 3 || len(resultCodes) != 20 {
		t.Fatalf("sizes %d %d %d", len(clearCodes), len(keepCodes), len(resultCodes))
	}
	for code := range resultCodes {
		inClear, inKeep := false, false
		for _, c := range clearCodes {
			inClear = inClear || c == code
		}
		for _, c := range keepCodes {
			inKeep = inKeep || c == code
		}
		if inClear == inKeep {
			t.Errorf("%s is in clear=%v keep=%v, want exactly one", code, inClear, inKeep)
		}
		if clearsR(code) != inClear {
			t.Errorf("clearsR(%s) = %v", code, clearsR(code))
		}
	}
	for _, c := range append(append([]string{}, clearCodes...), keepCodes...) {
		if !resultCodes[c] {
			t.Errorf("%s in a list but not the allowlist", c)
		}
	}
	for _, bogus := range []string{"bogus", ""} {
		if clearsR(bogus) {
			t.Errorf("clearsR(%q) = true", bogus)
		}
	}
}

// banners: the exact copy per code. alert codes render outside #result.
func TestResultBannersOverHTTP(t *testing.T) {
	opts, sign := jwksAndSigner(t, nil)
	f := newAdminFake(t, okAdmins)
	f.SetStoredFor(gid, okMembers)
	srv := direct(t, opts, f, 0, nil)
	tok := sign(adminEmail, wantAud)
	cases := []struct {
		code, email string
		count       int
		want        string
		alert       bool
		refill      bool
	}{
		{codeAdded, "dave@example.test", 6, `<div class="banner ok"><strong>Added dave@example.test.</strong> They can sign in now. 6 members.</div>`, false, false},
		{codeRemoved, "bob@example.test", 1, `<div class="banner ok"><strong>Removed bob@example.test.</strong> 1 member. Their access ends when their current sign-in expires; to cut it off now, use &#34;Revoke user session&#34; in the Cloudflare dashboard.</div>`, false, false},
		{codeNoopAdd, "bob@example.test", 0, `<div class="banner"><strong>bob@example.test is already a member.</strong> Nothing was changed.</div>`, false, false},
		{codeNoopRm, "zed@example.test", 0, `<div class="banner"><strong>zed@example.test is not a member.</strong> Nothing was changed.</div>`, false, false},
		{codeRefusedSelf, "", 0, `<div class="banner warn"><strong>You can&#39;t remove yourself here.</strong>`, false, false},
		{codeRefusedAdmin, "second@example.test", 0, `<strong>second@example.test is a platform admin and can&#39;t be removed here.</strong>`, false, false},
		{codeRefusedLast, "alice@example.test", 0, `<strong>alice@example.test is the last member.</strong>`, false, false},
		{codeTooBig, "", 0, `<strong>The member list is too long to change here.</strong>`, false, false},
		{codeStale, "", 0, `<strong>The member list changed since you reviewed it.</strong> Nothing was changed. Review the list and try again.`, false, false},
		{codeExpired, "", 0, `<strong>Your sign-in expired before the change was made.</strong> Nothing was changed. Review it again.`, false, false},
		{codeRejected, "", 0, `<strong>That request could not be processed.</strong> Nothing was changed. Review it again from the list.`, false, false},
		{codeBusyAdd, "dave@example.test", 0, `<strong>Another change is in progress.</strong> The member list was left unchanged. Wait a few seconds, then press Review add again.`, true, true},
		{codeBusyRm, "bob@example.test", 0, `<strong>Another change is in progress.</strong> The member list was left unchanged. Wait a few seconds, then press Remove again.`, true, false},
		{codeErrorAdd, "dave@example.test", 0, `<strong>Couldn&#39;t reach Cloudflare.</strong> The member list was left unchanged.`, true, true},
		{codeErrorRm, "bob@example.test", 0, `<strong>Couldn&#39;t reach Cloudflare.</strong> The member list was left unchanged.`, true, false},
		{codeErrorLockAdd, "dave@example.test", 0, `<strong>The portal could not take the change lock.</strong> Nothing was changed. Tell the platform operator`, true, true},
		{codeErrorLockRm, "bob@example.test", 0, `<strong>The portal could not take the change lock.</strong> Nothing was changed. Tell the platform operator`, true, false},
		{codeUnknown, "bob@example.test", 0, `<strong>The change may or may not have been made.</strong> Cloudflare did not confirm it. Check the list below before trying again.`, true, false},
		{codeAuditFailedAdd, "dave@example.test", 0, `<strong>Added dave@example.test, but the audit log could not be written.</strong> The change was made.`, true, false},
		{codeAuditFailedRm, "bob@example.test", 0, `<strong>Removed bob@example.test, but the audit log could not be written.</strong> The change was made.`, true, false},
	}
	if len(cases) != len(resultCodes) {
		t.Fatalf("%d cases for %d codes", len(cases), len(resultCodes))
	}
	for _, c := range cases {
		r := do(t, http.MethodGet, srv.URL+"/?r="+url.QueryEscape(signResult(testKey, result{Code: c.code, Email: c.email, Count: c.count}, time.Now())), tok)
		if r.status != 200 || !strings.Contains(r.body, c.want) {
			t.Errorf("%s: %d, missing %q in %s", c.code, r.status, c.want, r.body)
			continue
		}
		open := `<div role="status" id="result"`
		if clearsR(c.code) {
			open += ` data-clear-r="true"`
		}
		i := strings.Index(r.body, open+">")
		if i < 0 {
			t.Errorf("%s: no #result with the right data-clear-r in %s", c.code, r.body)
			continue
		}
		rest := r.body[i+len(open)+1:]
		if c.alert {
			// The live region is empty and the alert is a sibling after it, never inside it.
			if !strings.HasPrefix(rest, "</div>") || strings.Count(r.body, `role="alert"`) != 1 || strings.Index(r.body, `role="alert"`) < i {
				t.Errorf("%s: alert not a sibling after an empty #result: %s", c.code, r.body)
			}
		} else {
			if !strings.HasPrefix(rest, `<div class="banner`) || strings.Contains(r.body, `role="alert"`) {
				t.Errorf("%s: banner not inside #result, or an alert also present: %s", c.code, r.body)
			}
		}
		if strings.Count(r.body, `class="banner`)+strings.Count(r.body, `role="alert"`) != 1 {
			t.Errorf("%s: not exactly one banner or alert", c.code)
		}
		filled := strings.Contains(r.body, `value="dave@example.test"`)
		if filled != c.refill {
			t.Errorf("%s: input re-filled = %v, want %v", c.code, filled, c.refill)
		}
		if strings.Contains(r.body, `<form class="add" method="post" action="/add" novalidate><label for="email">Email address</label>
      <input type="email" id="email" name="email" autocomplete="off" aria-describedby="email-hint" value="bob@example.test"`) {
			t.Errorf("%s: a -rm code re-filled the Add input", c.code)
		}
	}
}

func TestBadResultTokenShowsNoBannerAndKeepsR(t *testing.T) {
	logs := captureLog(t)
	opts, sign := jwksAndSigner(t, nil)
	f := newAdminFake(t, okAdmins)
	f.SetStoredFor(gid, okMembers)
	srv := direct(t, opts, f, 0, nil)
	tok := sign(adminEmail, wantAud)
	good := signResult(testKey, result{Code: codeAdded, Email: "dave@example.test", Count: 4}, time.Now())
	forged := signResult([]byte("another-key-another-key-another-"), result{Code: codeAdded, Email: "dave@example.test", Count: 4}, time.Now())
	expired := signResult(testKey, result{Code: codeAdded, Email: "dave@example.test", Count: 4}, time.Now().Add(-resultTTL-time.Minute))
	unknownCode := signResult(testKey, result{Code: "bogus", Email: "dave@example.test"}, time.Now())
	for name, q := range map[string]string{
		"plain list":   "",
		"forged":       "?r=" + url.QueryEscape(forged),
		"tampered":     "?r=" + url.QueryEscape(good[:len(good)-3]+"AAA"),
		"expired":      "?r=" + url.QueryEscape(expired),
		"unknown code": "?r=" + url.QueryEscape(unknownCode),
		"free text":    "?r=Added+evil%40example.test",
	} {
		r := do(t, http.MethodGet, srv.URL+"/"+q, tok)
		if r.status != 200 || strings.Contains(r.body, `class="banner`) || strings.Contains(r.body, `role="alert"`) ||
			strings.Contains(r.body, "data-clear-r") || !strings.Contains(r.body, `<div role="status" id="result"></div>`) ||
			strings.Contains(r.body, "evil@example.test") {
			t.Errorf("%s: %d %s", name, r.status, r.body)
		}
	}
	out := logs.String()
	if strings.Contains(out, good) || strings.Contains(out, "dave@example.test") {
		t.Fatalf("log leaked a token or email: %s", out)
	}
}

func TestResultCopyNeverComesFromQueryText(t *testing.T) {
	opts, sign := jwksAndSigner(t, nil)
	f := newAdminFake(t, okAdmins)
	f.SetStoredFor(gid, okMembers)
	srv := direct(t, opts, f, 0, nil)
	r := do(t, http.MethodGet, srv.URL+"/?r=added&code=added&email=evil%40example.test", sign(adminEmail, wantAud))
	if strings.Contains(r.body, "evil@example.test") || strings.Contains(r.body, `class="banner`) {
		t.Fatalf("banner from query text: %s", r.body)
	}
}

func TestSigninPageOnMutationPosts(t *testing.T) {
	opts, sign := jwksAndSigner(t, nil)
	f := newAdminFake(t, okAdmins)
	f.SetStoredFor(gid, okMembers)
	srv := direct(t, opts, f, 0, nil)
	for _, path := range []string{"/add", "/rm", "/add/confirm", "/rm/confirm"} {
		for name, tok := range map[string]string{"missing": "", "malformed": "not.a.jwt", "wrong aud": sign(adminEmail, "OTHER-AUD")} {
			r := do(t, http.MethodPost, srv.URL+path, tok)
			if r.status != 401 || !strings.HasPrefix(r.header.Get("Content-Type"), "text/html") || r.header.Get("Cache-Control") != "no-store" {
				t.Fatalf("%s %s: %d %v", path, name, r.status, r.header)
			}
			checkTitle(t, r.body, "Sign in again")
			for _, want := range []string{"Your sign-in expired", "Nothing was changed. Sign in again, then review the change once more.", `href="/"`} {
				if !strings.Contains(r.body, want) {
					t.Fatalf("%s %s: missing %q", path, name, want)
				}
			}
			if strings.Contains(r.body, "example.test") || strings.Contains(r.body, `class="who"`) {
				t.Fatalf("%s %s: signin page carries member or identity data: %s", path, name, r.body)
			}
			noInline(t, "signin", r.body)
			checkHeaders(t, r.header)
		}
	}
	if len(f.Requests()) != 0 {
		t.Fatal("an unauthenticated POST reached Cloudflare")
	}
	// Every other path and method keeps the plain-text 401.
	for _, c := range [][2]string{{http.MethodGet, "/add"}, {http.MethodPost, "/"}, {http.MethodPost, "/nope"}, {http.MethodGet, "/rm/confirm"}, {http.MethodPut, "/add"}} {
		r := do(t, c[0], srv.URL+c[1], "")
		if r.status != 401 || r.body != "Sign-in required" || !strings.HasPrefix(r.header.Get("Content-Type"), "text/plain") {
			t.Fatalf("%s %s: %d %q", c[0], c[1], r.status, r.body)
		}
	}
}

// A POST whose JWT verification is cut off by the request budget stays plain text.
func TestBudgetExpiryDuringJWKSOnMutationPostIsPlainText(t *testing.T) {
	opts, sign, _ := blockedJWKS(t)
	f := newAdminFake(t, okAdmins)
	const budget = time.Second
	srv := direct(t, opts, f, budget, nil)
	r := do(t, http.MethodPost, srv.URL+"/add", sign(adminEmail, wantAud))
	if r.status != 401 || r.body != "Sign-in required" || !strings.HasPrefix(r.header.Get("Content-Type"), "text/plain") {
		t.Fatalf("budget expiry on POST /add: %d %q %v", r.status, r.body, r.header)
	}
}
