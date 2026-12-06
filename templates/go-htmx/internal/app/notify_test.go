package app

import (
	"context"
	"html"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/views"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/platform"
)

const zwsp = "​"

// hx is a same-origin htmx form POST (an empty body, as a button's hx-post sends).
func hx(path string) req {
	return req{method: "POST", path: path, header: formHeaders(map[string]string{"HX-Request": "true"})}
}

// hxGet is an htmx GET (the retarget headers on an error are for htmx requests only).
func hxGet(path string) req {
	return req{method: "GET", path: path, header: map[string]string{"HX-Request": "true"}}
}

// seedSetUp makes the viewer already set up for phone.
func (e *notifsEnv) seedSetUp() { e.store.ntfyUsers[testEmail] = "u-9" }

func (e *notifsEnv) get(path string) *httptest.ResponseRecorder {
	return e.do(req{method: "GET", path: path, header: map[string]string{"HX-Request": "true"}})
}

func mustCode(t *testing.T, name string, rec *httptest.ResponseRecorder, want int) string {
	t.Helper()
	if rec.Code != want {
		t.Fatalf("%s = %d, want %d: %s", name, rec.Code, want, rec.Body.String())
	}
	return rec.Body.String()
}

func mustContain(t *testing.T, name, body string, wants ...string) {
	t.Helper()
	body = html.UnescapeString(body) // templ escapes apostrophes and ampersands
	for _, w := range wants {
		if !strings.Contains(body, w) {
			t.Errorf("%s lacks %q in %s", name, w, body)
		}
	}
}

func mustNotContain(t *testing.T, name, body string, nots ...string) {
	t.Helper()
	for _, n := range nots {
		if strings.Contains(body, n) {
			t.Errorf("%s contains %q", name, n)
		}
	}
}

// mustErrorFragment asserts a server-written phone error: status, headers and message.
func mustErrorFragment(t *testing.T, name string, rec *httptest.ResponseRecorder, status int, target, msg string) {
	t.Helper()
	body := mustCode(t, name, rec, status)
	if rec.Header().Get("X-App-Fragment") != "1" || rec.Header().Get("HX-Retarget") != target || rec.Header().Get("HX-Reswap") != "innerHTML" {
		t.Errorf("%s headers = %v, want X-App-Fragment, HX-Retarget %s, HX-Reswap innerHTML", name, rec.Header(), target)
	}
	mustContain(t, name, body, msg)
}

func TestNotifsOffMeansNoNotifyRoutesAndNoPhoneSection(t *testing.T) {
	hn := newHarness(t)
	for _, c := range []req{
		{method: "GET", path: "/notify"}, {method: "GET", path: "/notify/ntfy/reset-confirm"},
		hx("/notify/ntfy"), hx("/notify/ntfy/reset"), hx("/notify/ntfy/test"),
		hx("/notify/destinations"), hx("/notify/destinations/1/check"), {method: "GET", path: "/notify/destinations/1/remove-confirm"},
	} {
		if rec := hn.do(c); rec.Code != 404 {
			t.Errorf("%s %s = %d, want 404", c.method, c.path, rec.Code)
		}
	}
	page := mustCode(t, "GET /", hn.do(req{method: "GET", path: "/"}), 200)
	mustNotContain(t, "page", page, `id="phone"`, "Phone notifications")
}

// The 401-without-identity and security-header checks for the /notify* routes live in the shared tables in
// server_test.go (routeTable, responseKinds).

func TestNotifyWrongMethodsAre405WithAllow(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	for _, c := range []struct{ method, path, allow string }{
		{"POST", "/notify", "GET"}, {"DELETE", "/notify", "GET"}, {"HEAD", "/notify", "GET"},
		{"GET", "/notify/ntfy", "POST"}, {"GET", "/notify/ntfy/reset", "POST"}, {"GET", "/notify/ntfy/test", "POST"},
		{"POST", "/notify/ntfy/reset-confirm", "GET"},
	} {
		rec := e.do(req{method: c.method, path: c.path, header: formHeaders(nil)})
		if rec.Code != 405 || rec.Header().Get("Allow") != c.allow {
			t.Errorf("%s %s = %d, Allow %q, want 405 with %q", c.method, c.path, rec.Code, rec.Header().Get("Allow"), c.allow)
		}
	}
}

func TestOneTimePasswordSurvivesAClientDisconnect(t *testing.T) {
	gone, cancel := context.WithCancel(context.Background())
	cancel()

	e := newNotifsEnv(t, "demo")
	setup := hx("/notify/ntfy")
	setup.ctx = gone
	// The body is empty: rendering honours the cancelled context. What matters is the write and the notifier call.
	mustCode(t, "setup", e.do(setup), 200)
	if e.store.ntfyUsers[testEmail] == "" {
		t.Error("the local write was rolled back: the issued password is lost")
	}
	if e.n.ctxErrs[0] != nil {
		t.Errorf("Provision ran on the request context (err %v)", e.n.ctxErrs[0])
	}

	e = newNotifsEnv(t, "demo")
	e.seedSetUp()
	reset := hx("/notify/ntfy/reset")
	reset.ctx = gone
	mustCode(t, "reset", e.do(reset), 200)
	if e.n.resetCalls != 1 || e.n.ctxErrs[0] != nil {
		t.Errorf("ResetPassword ran on the request context (err %v)", e.n.ctxErrs[0])
	}
}

func TestNoKeyOrdersTheNotSetUpConflictFirst(t *testing.T) {
	// Not set up and no key: the more specific 409 wins for reset and test (setup has no such precondition).
	e := newNotifsEnv(t, "demo")
	e.srv.Notifs = nil
	mustErrorFragment(t, "reset", e.do(hx("/notify/ntfy/reset")), 409, "#phone-alert", views.NtfyNotSetUpText)
	mustErrorFragment(t, "test", e.do(hx("/notify/ntfy/test")), 409, "#test-status", views.NtfyNotSetUpText)
	mustErrorFragment(t, "setup", e.do(hx("/notify/ntfy")), 500, "#phone-alert", views.NotifyUnavailableText)
}

func TestNoKeyMakesWritesUnavailableAndReadsStillWork(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.srv.Notifs = nil
	e.seedSetUp()
	for _, path := range []string{"/notify/ntfy", "/notify/ntfy/reset", "/notify/ntfy/test"} {
		mustErrorFragment(t, path, e.do(hx(path)), 500, "#phone-alert", views.NotifyUnavailableText)
	}
	mustCode(t, "GET /notify", e.get("/notify"), 200) // the read path never needs the notifier
}

func TestStateReadFailures(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.store.failPhone = errBoom
	mustErrorFragment(t, "GET /notify", e.get("/notify"), 500, "#phone-alert", views.PhoneUnknownText)

	page := mustCode(t, "GET /", e.get("/"), 200)
	if !regexp.MustCompile(`<div id="phone-body"[^>]*></div>`).MatchString(page) {
		t.Errorf("#phone-body is not empty: %s", page)
	}
	mustContain(t, "page", page, `<div id="phone-alert" role="alert"><div class="alert"><p>`+views.PhoneUnknownText, "No notes yet")
}

func TestSetupShowsThePasswordOnceInTheOOBSlotAndCollapsesThePanel(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	rec := e.do(hx("/notify/ntfy"))
	body := mustCode(t, "setup", rec, 200)
	if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("X-App-Fragment") != "1" {
		t.Errorf("headers = %v", rec.Header())
	}
	if rec.Header().Get("HX-Reswap") != "" {
		t.Error("a successful setup must swap")
	}
	mustContain(t, "setup", body, `<div id="secret-slot" hx-swap-oob="innerHTML">`, "first-pw", "Dismiss", "Copy password",
		`aria-expanded="false"`, "Show setup again", "Open the setup page", "notifs-setup.4irl.app")
	mustNotContain(t, "setup", body, "Hide setup", `id="ntfy-setup"`)
	if i := strings.Index(body, `id="secret-slot"`); strings.Contains(body[:i], "first-pw") {
		t.Error("the password is inside #phone-body")
	}
	if n := strings.Count(body, "autofocus"); n != 1 {
		t.Errorf("autofocus count = %d, want 1 (the secret heading)", n)
	}
	mustContain(t, "setup", body, `<h2 id="secret-h" tabindex="-1" autofocus>`)

	for _, path := range []string{"/", "/notify", "/notify?setup=hidden"} {
		mustNotContain(t, "GET "+path, e.get(path).Body.String(), "first-pw")
	}

	// A repeat setup issues no password: the body only, expanded, with no #secret-slot.
	again := mustCode(t, "repeat setup", e.do(hx("/notify/ntfy")), 200)
	mustNotContain(t, "repeat setup", again, "secret-slot", "first-pw", "autofocus", "Show setup again")
	mustContain(t, "repeat setup", again, `aria-expanded="true"`, "Hide setup", `id="ntfy-setup"`)
	if e.n.provisionCount() != 1 {
		t.Errorf("provisioned %d times, want 1", e.n.provisionCount())
	}
}

func TestSetupPanelStateOnReads(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.seedSetUp()
	for path, collapsed := range map[string]bool{"/notify": false, "/notify?setup=hidden": true, "/notify?setup=x": false} {
		body := mustCode(t, path, e.get(path), 200)
		if collapsed {
			mustContain(t, path, body, `aria-expanded="false"`, "Show setup again")
			mustNotContain(t, path, body, `id="ntfy-setup"`)
		} else {
			mustContain(t, path, body, `aria-expanded="true"`, "Hide setup", `id="ntfy-setup"`)
		}
		if n := strings.Count(body, "autofocus"); n != 1 {
			t.Errorf("%s autofocus count = %d, want 1 (the toggle)", path, n)
		}
		if !regexp.MustCompile(`<button[^>]*id="ntfy-toggle"[^>]*\bautofocus\b`).MatchString(body) {
			t.Errorf("%s: autofocus is not on #ntfy-toggle: %s", path, body)
		}
		// The webhook kind hint legitimately says "signing secret"; what must be absent is the one-time panel and its values.
		mustNotContain(t, path, body, `class="secret"`, `id="secret-h"`, "first-pw", "reset-pw")
	}
	page := e.get("/").Body.String()
	mustContain(t, "GET /", page, `aria-expanded="true"`, "Hide setup")
	mustNotContain(t, "GET /", page, "autofocus") // the page must not steal focus on load
}

func TestPhoneReadFailingAfterTheMutationKeepsTheSecret(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.store.failCounts = errBoom
	rec := e.do(hx("/notify/ntfy"))
	body := mustCode(t, "setup", rec, 200)
	if rec.Header().Get("HX-Reswap") != "none" || rec.Header().Get("X-App-Fragment") != "1" {
		t.Errorf("headers = %v, want HX-Reswap none", rec.Header())
	}
	mustContain(t, "setup", body, `id="secret-slot" hx-swap-oob="innerHTML"`, "first-pw", `id="phone-alert" role="alert" hx-swap-oob="innerHTML"`, views.PhoneRefreshFailedText)
	mustNotContain(t, "setup", body, "<ul", "Hide setup")
	if e.store.ntfyUsers[testEmail] == "" {
		t.Error("the mutation did not complete")
	}

	// A repeat setup (no new password) has only the OOB alert.
	rec = e.do(hx("/notify/ntfy"))
	again := mustCode(t, "repeat", rec, 200)
	if rec.Header().Get("HX-Reswap") != "none" {
		t.Errorf("repeat HX-Reswap = %q", rec.Header().Get("HX-Reswap"))
	}
	mustContain(t, "repeat", again, views.PhoneRefreshFailedText)
	mustNotContain(t, "repeat", again, "secret-slot", "<ul")

	// Reset keeps both the secret and the emptied confirm slot.
	rec = e.do(hx("/notify/ntfy/reset"))
	reset := mustCode(t, "reset", rec, 200)
	if rec.Header().Get("HX-Reswap") != "none" {
		t.Errorf("reset HX-Reswap = %q", rec.Header().Get("HX-Reswap"))
	}
	mustContain(t, "reset", reset, "reset-pw", `id="confirm-slot" hx-swap-oob="innerHTML"`, views.PhoneRefreshFailedText)
	mustNotContain(t, "reset", reset, "<ul")
}

func TestResetBeforeSetupIs409AndItsConfirmToo(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	mustErrorFragment(t, "reset", e.do(hx("/notify/ntfy/reset")), 409, "#phone-alert", views.NtfyNotSetUpText)
	mustErrorFragment(t, "reset-confirm", e.get("/notify/ntfy/reset-confirm"), 409, "#phone-alert", views.NtfyNotSetUpText)
	if e.n.resetCalls != 0 {
		t.Error("reset reached the notifier")
	}
}

func TestResetSuccessShowsTheNewPasswordAndEmptiesTheConfirm(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.seedSetUp()
	rec := e.do(hx("/notify/ntfy/reset"))
	body := mustCode(t, "reset", rec, 200)
	mustContain(t, "reset", body, `id="secret-slot" hx-swap-oob="innerHTML"`, "reset-pw", `<div id="confirm-slot" hx-swap-oob="innerHTML"></div>`,
		"Show setup again", `<h2 id="secret-h" tabindex="-1" autofocus>`)
	if n := strings.Count(body, "autofocus"); n != 1 {
		t.Errorf("autofocus count = %d, want 1", n)
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Error("the secret response is cacheable")
	}
	if i := strings.Index(body, `id="secret-slot"`); strings.Contains(body[:i], "reset-pw") {
		t.Error("the password is inside #phone-body")
	}
}

func TestResetFailures(t *testing.T) {
	cases := map[string]struct {
		prep   func(*notifsEnv)
		status int
		msg    string
	}{
		"429 relayed":      {func(e *notifsEnv) { e.n.resetErr = &platform.NotifsError{Status: 429} }, 429, views.RateLimitedText},
		"500 unavailable":  {func(e *notifsEnv) { e.n.resetErr = &platform.NotifsError{Status: 500} }, 500, views.NotifyUnavailableText},
		"blank password":   {func(e *notifsEnv) { e.n.resetRes = platform.PasswordReset{} }, 500, views.NotifyUnavailableText},
		"404 not set up":   {func(e *notifsEnv) { e.n.resetErr = &platform.NotifsError{Status: 404} }, 409, views.NtfyNotSetUpText},
		"500 store (read)": {func(e *notifsEnv) { e.store.failPhone = errBoom }, 500, views.PhoneInternalText},
	}
	for name, c := range cases {
		e := newNotifsEnv(t, "demo")
		e.seedSetUp()
		c.prep(e)
		rec := e.do(hx("/notify/ntfy/reset"))
		mustErrorFragment(t, name, rec, c.status, "#phone-alert", c.msg)
		if rec.Header().Get("Retry-After") != "" {
			t.Errorf("%s carries Retry-After", name)
		}
		mustNotContain(t, name, rec.Body.String(), "reset-pw", "secret-slot")
	}
}

func TestProvisionFailuresAreFragmentErrors(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.n.provisionErr = &platform.NotifsError{Status: 500}
	mustErrorFragment(t, "provision", e.do(hx("/notify/ntfy")), 500, "#phone-alert", views.NotifyUnavailableText)

	e = newNotifsEnv(t, "demo")
	e.store.failSetNtfy = errBoom
	mustErrorFragment(t, "local write", e.do(hx("/notify/ntfy")), 500, "#phone-alert", views.PhoneInternalText)
	if strings.Contains(e.logs.String(), "first-pw") {
		t.Error("the password was logged")
	}

	// An empty user id from the notifier is retryable-unavailable: nothing is stored, no panel is shown.
	e = newNotifsEnv(t, "demo")
	e.n.provisionOverride = &platform.Provisioned{Password: "orphan-pw"}
	rec := e.do(hx("/notify/ntfy"))
	mustErrorFragment(t, "empty user id", rec, 500, "#phone-alert", views.NotifyUnavailableText)
	mustNotContain(t, "empty user id", rec.Body.String(), "orphan-pw", "secret-slot")
	if e.store.ntfyUsers[testEmail] != "" {
		t.Error("an empty user id was stored")
	}
}

func TestThePasswordIsNeverLogged(t *testing.T) {
	// Every path where the secret is in scope while a log line may be written: success, reset, and the post-mutation
	// read failure (setup and reset).
	for name, run := range map[string]func(e *notifsEnv){
		"setup": func(e *notifsEnv) { e.do(hx("/notify/ntfy")) },
		"reset": func(e *notifsEnv) { e.seedSetUp(); e.do(hx("/notify/ntfy/reset")) },
		"setup, read failing": func(e *notifsEnv) {
			e.store.failCounts = errBoom
			e.do(hx("/notify/ntfy"))
		},
		"reset, read failing": func(e *notifsEnv) {
			e.seedSetUp()
			e.store.failCounts = errBoom
			e.do(hx("/notify/ntfy/reset"))
		},
	} {
		e := newNotifsEnv(t, "demo")
		run(e)
		if strings.Contains(e.logs.String(), "first-pw") || strings.Contains(e.logs.String(), "reset-pw") {
			t.Errorf("%s: the password was logged: %s", name, e.logs.String())
		}
		if strings.Contains(name, "failing") && !strings.Contains(e.logs.String(), "phone state read failed") {
			t.Errorf("%s: the read failure was not logged", name)
		}
	}
}

func TestNtfyTestCooldownAndAlternatingSuffix(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.seedSetUp()
	first := mustCode(t, "first test", e.do(hx("/notify/ntfy/test")), 200)
	mustContain(t, "first test", first, `<p id="test-status" hx-swap-oob="innerHTML">`, `id="test-indicator"`, views.TestSentPhoneText+"</p>")
	mustNotContain(t, "first test", first, zwsp)

	rec := e.do(hx("/notify/ntfy/test"))
	mustErrorFragment(t, "second test", rec, 429, "#test-status", views.RateLimitedText)
	if rec.Header().Get("Retry-After") != "30" {
		t.Errorf("Retry-After = %q, want 30", rec.Header().Get("Retry-After"))
	}
	mustContain(t, "second test", rec.Body.String(), views.RateLimitedText+zwsp, `id="test-indicator"`)

	rec = e.do(hx("/notify/ntfy/test"))
	if body := mustCode(t, "third test", rec, 429); strings.Contains(body, zwsp) {
		t.Error("the third status render has the suffix again")
	}
	if e.n.sendCount() != 1 {
		t.Errorf("sent %d, want 1", e.n.sendCount())
	}
	e.clock.advance(31 * time.Second)
	mustCode(t, "after cooldown", e.do(hx("/notify/ntfy/test")), 200)
	if e.n.sendCount() != 2 {
		t.Errorf("sent %d, want 2", e.n.sendCount())
	}
}

func TestNtfyTestFailures(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	mustErrorFragment(t, "not set up", e.do(hx("/notify/ntfy/test")), 409, "#test-status", views.NtfyNotSetUpText)

	e = newNotifsEnv(t, "demo")
	e.seedSetUp()
	e.n.sendErrs = []error{&platform.NotifsError{Status: 429}}
	rec := e.do(hx("/notify/ntfy/test"))
	mustErrorFragment(t, "relayed 429", rec, 429, "#test-status", views.RateLimitedText)
	if rec.Header().Get("Retry-After") != "" {
		t.Error("a relayed 429 carries Retry-After")
	}

	e = newNotifsEnv(t, "demo")
	e.seedSetUp()
	e.n.sendErrs = []error{&platform.NotifsError{Status: 422, Message: platform.MsgNoDestMatched}}
	mustErrorFragment(t, "no destination", e.do(hx("/notify/ntfy/test")), 409, "#test-status", views.NtfyNotSetUpText)

	e = newNotifsEnv(t, "demo")
	e.seedSetUp()
	e.n.sendErrs = []error{&platform.NotifsError{Status: 500}}
	mustErrorFragment(t, "500", e.do(hx("/notify/ntfy/test")), 500, "#phone-alert", views.NotifyUnavailableText)

	e = newNotifsEnv(t, "demo")
	e.seedSetUp()
	e.store.failPhone = errBoom
	mustErrorFragment(t, "500 internal", e.do(hx("/notify/ntfy/test")), 500, "#phone-alert", views.PhoneInternalText)
	if e.n.sendCount() != 0 {
		t.Error("a store failure still sent")
	}
}

func TestResetConfirmStoreFailureIs500Internal(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.seedSetUp()
	e.store.failPhone = errBoom
	mustErrorFragment(t, "reset-confirm", e.get("/notify/ntfy/reset-confirm"), 500, "#phone-alert", views.PhoneInternalText)
}

func TestTestCooldownIsPerPersonAndRoundsRetryAfterUp(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.seedSetUp()
	const other = "other@example.test"
	e.store.ntfyUsers[other] = "u-10"
	mustCode(t, "first", e.do(hx("/notify/ntfy/test")), 200)
	second := hx("/notify/ntfy/test")
	second.header["X-Test-Email"] = other
	mustCode(t, "another person", e.do(second), 200)

	e.clock.advance(10*time.Second + 500*time.Millisecond) // 19.5 s left
	rec := e.do(hx("/notify/ntfy/test"))
	mustCode(t, "inside the cooldown", rec, 429)
	if got := rec.Header().Get("Retry-After"); got != "20" {
		t.Errorf("Retry-After = %q, want 20 (19.5 s rounded up)", got)
	}
}

func TestAFailedTestSendStillStartsTheCooldown(t *testing.T) {
	// Deliberate (as in go-react): the slot is taken before the send, so a failing notifier is not hammered.
	e := newNotifsEnv(t, "demo")
	e.seedSetUp()
	e.n.sendErrs = []error{&platform.NotifsError{Status: 500}}
	mustErrorFragment(t, "failing send", e.do(hx("/notify/ntfy/test")), 500, "#phone-alert", views.NotifyUnavailableText)
	rec := e.do(hx("/notify/ntfy/test"))
	mustErrorFragment(t, "retry", rec, 429, "#test-status", views.RateLimitedText)
	if rec.Header().Get("Retry-After") != "30" || e.n.sendCount() != 1 {
		t.Errorf("Retry-After %q, sends %d, want 30 and 1", rec.Header().Get("Retry-After"), e.n.sendCount())
	}
}

func TestNotifyPostsWithoutHXRequestAreRefusedBeforeAnySideEffect(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.seedSetUp()
	for _, path := range []string{"/notify/ntfy", "/notify/ntfy/reset", "/notify/ntfy/test"} {
		rec := e.do(req{method: "POST", path: path, header: formHeaders(nil)})
		if rec.Code != 400 || strings.TrimSpace(rec.Body.String()) != "JavaScript required" || rec.Header().Get("X-App-Fragment") != "" ||
			!strings.HasPrefix(rec.Header().Get("Content-Type"), "text/plain") {
			t.Errorf("%s = %d %q %v", path, rec.Code, rec.Body.String(), rec.Header())
		}
	}
	if e.n.provisionCount() != 0 || e.n.resetCalls != 0 || e.n.sendCount() != 0 || e.store.recordMemberCalls != 0 {
		t.Error("a refused request had a side effect")
	}
	// The limiter is untouched: the first real test still passes.
	mustCode(t, "test", e.do(hx("/notify/ntfy/test")), 200)
}

func TestRequireHXRunsAfterTheGuardOnNotifyPosts(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	cross := e.do(req{method: "POST", path: "/notify/ntfy", header: map[string]string{"Content-Type": formType, "Origin": "https://evil.test", "Sec-Fetch-Site": "cross-site"}})
	if cross.Code != 403 {
		t.Errorf("cross-site = %d, want 403", cross.Code)
	}
	if rec := e.do(req{method: "POST", path: "/notify/ntfy", json: true, body: "{}", header: map[string]string{"Origin": "https://" + testHost, "Sec-Fetch-Site": "same-origin"}}); rec.Code != 415 {
		t.Errorf("json = %d, want 415", rec.Code)
	}
	if rec := e.do(req{method: "POST", path: "/notify/ntfy", body: strings.Repeat("a", 5000), header: formHeaders(map[string]string{"Content-Length": "5000"})}); rec.Code != 413 {
		t.Errorf("oversized = %d, want 413", rec.Code)
	}
	if e.n.provisionCount() != 0 {
		t.Error("a refused request provisioned")
	}
}

func TestPhoneShellOrderFocusTargetsNoscriptAndSync(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.seedSetUp()
	page := e.get("/").Body.String()

	order := []string{`id="phone-h"`, `id="phone-alert"`, `id="secret-slot"`, `id="phone-body"`, `id="test-status"`, `id="destinations-status"`, `id="confirm-slot"`, "<noscript>"}
	last := -1
	for _, m := range order {
		i := strings.Index(page, m)
		if i < 0 || i < last {
			t.Fatalf("%s is missing or out of order", m)
		}
		last = i
	}
	mustContain(t, "page", page, `<h2 id="phone-h" tabindex="-1">`, "needs JavaScript")
	body := page[strings.Index(page, `id="phone-body"`):strings.Index(page, `id="test-status"`)]
	mustNotContain(t, "phone-body", body, `id="phone-h"`, `id="phone-alert"`, `id="test-status"`, `id="destinations-status"`)

	all := page + e.get("/notify/ntfy/reset-confirm").Body.String()
	tags := regexp.MustCompile(`<[a-z]+ [^>]*\bhx-(?:get|post)=[^>]*>`).FindAllString(all, -1)
	// Cross-check the scan: a tag it silently dropped (e.g. an attribute value containing ">") shows as a count mismatch.
	if want := strings.Count(all, ` hx-get="`) + strings.Count(all, ` hx-post="`); len(tags) != want {
		t.Fatalf("scanned %d htmx trigger tags, but the page has %d hx-get/hx-post attributes", len(tags), want)
	}
	if len(tags) < 4 {
		t.Fatalf("found %d htmx triggers, want at least 4", len(tags))
	}
	for _, tag := range tags {
		if strings.Contains(tag, `hx-get="/notes`) || strings.Contains(tag, `hx-post="/notes`) || strings.Contains(tag, `hx-post="/tasks`) {
			continue // the notes and task triggers are pinned elsewhere
		}
		mustContain(t, "trigger", tag, `hx-sync="`, `data-alert="phone-alert"`)
		switch {
		case strings.Contains(tag, "reset-confirm"):
			mustContain(t, "confirm opener", tag, `hx-sync="#confirm-slot:replace"`, `hx-target="#confirm-slot"`, `hx-swap="innerHTML"`)
		case strings.Contains(tag, "/notify/ntfy/test"):
			mustContain(t, "ntfy test", tag, `hx-sync="this:drop"`, `hx-swap="none"`, `data-clear-status="test-status"`)
		default:
			mustContain(t, "phone-body trigger", tag, `hx-sync="#phone-body:queue last"`, `hx-target="#phone-body"`, `hx-swap="innerHTML"`)
		}
	}
	// Set up phone and Yes-reset lock against a double click.
	fresh := newNotifsEnv(t, "demo").get("/").Body.String()
	mustContain(t, "fresh page", fresh, `data-busy-lock`, "Set up phone", "Not set up yet")
	mustNotContain(t, "fresh page", fresh, "Send test")
}

func TestAppJSMarkers(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.seedSetUp()
	page := e.get("/").Body.String()
	mustContain(t, "page", page, `id="ntfy-generate"`)

	confirm := mustCode(t, "confirm", e.get("/notify/ntfy/reset-confirm"), 200)
	mustContain(t, "confirm", confirm, `class="alert confirm"`, `data-opener="ntfy-generate"`, "Yes, generate", "Cancel", views.NtfyResetNote)
	if !regexp.MustCompile(`<button[^>]*data-cancel[^>]*autofocus|<button[^>]*autofocus[^>]*data-cancel`).MatchString(confirm) {
		t.Errorf("Cancel lacks data-cancel and autofocus: %s", confirm)
	}
	if !regexp.MustCompile(`<button[^>]*data-busy-lock[^>]*>Yes, generate`).MatchString(confirm) {
		t.Errorf("Yes, generate lacks data-busy-lock: %s", confirm)
	}
	if n := strings.Count(confirm, "autofocus"); n != 1 {
		t.Errorf("confirm autofocus count = %d, want 1", n)
	}

	secret := e.do(hx("/notify/ntfy/reset")).Body.String()
	if !regexp.MustCompile(`<button[^>]*data-dismiss[^>]*>Dismiss`).MatchString(secret) {
		t.Errorf("Dismiss lacks data-dismiss: %s", secret)
	}
	mustContain(t, "secret", secret, `data-copy="reset-pw"`, `data-status="destinations-status"`)
	if !regexp.MustCompile(`<h2 id="secret-h" tabindex="-1" autofocus>`).MatchString(secret) {
		t.Error("the secret heading lacks tabindex and autofocus")
	}
}

func TestPasswordIsEscapedInTheSecretPanel(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.seedSetUp()
	e.n.resetRes = platform.PasswordReset{Password: `<b>"x"</b>`}
	body := mustCode(t, "reset", e.do(hx("/notify/ntfy/reset")), 200)
	const escaped = `&lt;b&gt;&#34;x&#34;&lt;/b&gt;`
	// Both the visible text and the data-copy attribute carry the escaped form; a double quote cannot end the attribute.
	if n := strings.Count(body, escaped); n != 2 {
		t.Errorf("escaped password appears %d times, want 2 (text and data-copy): %s", n, body)
	}
	mustNotContain(t, "reset", body, "<b>", `"x"`, `data-copy="<`)
	if !strings.Contains(body, `data-copy="`+escaped+`"`) { // not mustContain: it unescapes the body first
		t.Errorf("data-copy is not the escaped password: %s", body)
	}
}

// noFocusTwice counts the focus targets in one response: at most one autofocus / data-focus.
func noFocusTwice(t *testing.T, name, body string) {
	t.Helper()
	if n := strings.Count(body, "autofocus") + strings.Count(body, "data-focus"); n > 1 {
		t.Errorf("%s has %d focus targets, want at most 1: %s", name, n, body)
	}
}

func TestEverySuccessResponseHasAtMostOneFocusTargetAndIsNoStore(t *testing.T) {
	cases := map[string]struct {
		prep func(*notifsEnv)
		r    req
	}{
		"setup":                 {nil, hx("/notify/ntfy")},
		"setup, read failing":   {func(e *notifsEnv) { e.store.failCounts = errBoom }, hx("/notify/ntfy")},
		"repeat setup":          {func(e *notifsEnv) { e.seedSetUp() }, hx("/notify/ntfy")},
		"reset":                 {func(e *notifsEnv) { e.seedSetUp() }, hx("/notify/ntfy/reset")},
		"reset, read failing":   {func(e *notifsEnv) { e.seedSetUp(); e.store.failCounts = errBoom }, hx("/notify/ntfy/reset")},
		"send test":             {func(e *notifsEnv) { e.seedSetUp() }, hx("/notify/ntfy/test")},
		"confirm":               {func(e *notifsEnv) { e.seedSetUp() }, req{method: "GET", path: "/notify/ntfy/reset-confirm"}},
		"GET /notify":           {func(e *notifsEnv) { e.seedSetUp() }, req{method: "GET", path: "/notify"}},
		"GET /notify hidden":    {func(e *notifsEnv) { e.seedSetUp() }, req{method: "GET", path: "/notify?setup=hidden"}},
		"GET / (page)":          {func(e *notifsEnv) { e.seedSetUp() }, req{method: "GET", path: "/"}},
		"send test, not set up": {nil, hx("/notify/ntfy/test")},
	}
	for name, c := range cases {
		e := newNotifsEnv(t, "demo")
		if c.prep != nil {
			c.prep(e)
		}
		rec := e.do(c.r)
		noFocusTwice(t, name, rec.Body.String())
		if got := rec.Header().Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s (%d): Cache-Control = %q, want no-store", name, rec.Code, got)
		}
	}
}

// TestEveryNotifyErrorRowIsAServerWrittenFragment is the one table over the /notify* error responses: each carries
// HX-Retarget, HX-Reswap innerHTML and X-App-Fragment, and is no-store.
func TestEveryNotifyErrorRowIsAServerWrittenFragment(t *testing.T) {
	boom := errBoom
	rows := map[string]struct {
		prep   func(*notifsEnv)
		r      req
		status int
		target string
		msg    string
	}{
		"notify read failed":   {func(e *notifsEnv) { e.store.failPhone = boom }, hxGet("/notify"), 500, "#phone-alert", views.PhoneUnknownText},
		"setup no key":         {func(e *notifsEnv) { e.srv.Notifs = nil }, hx("/notify/ntfy"), 500, "#phone-alert", views.NotifyUnavailableText},
		"setup provision 500":  {func(e *notifsEnv) { e.n.provisionErr = &platform.NotifsError{Status: 500} }, hx("/notify/ntfy"), 500, "#phone-alert", views.NotifyUnavailableText},
		"setup store write":    {func(e *notifsEnv) { e.store.failSetNtfy = boom }, hx("/notify/ntfy"), 500, "#phone-alert", views.PhoneInternalText},
		"confirm before setup": {nil, hxGet("/notify/ntfy/reset-confirm"), 409, "#phone-alert", views.NtfyNotSetUpText},
		"confirm store":        {func(e *notifsEnv) { e.seedSetUp(); e.store.failPhone = boom }, hxGet("/notify/ntfy/reset-confirm"), 500, "#phone-alert", views.PhoneInternalText},
		"reset before setup":   {nil, hx("/notify/ntfy/reset"), 409, "#phone-alert", views.NtfyNotSetUpText},
		"reset store":          {func(e *notifsEnv) { e.seedSetUp(); e.store.failPhone = boom }, hx("/notify/ntfy/reset"), 500, "#phone-alert", views.PhoneInternalText},
		"reset no key":         {func(e *notifsEnv) { e.seedSetUp(); e.srv.Notifs = nil }, hx("/notify/ntfy/reset"), 500, "#phone-alert", views.NotifyUnavailableText},
		"reset 429":            {func(e *notifsEnv) { e.seedSetUp(); e.n.resetErr = &platform.NotifsError{Status: 429} }, hx("/notify/ntfy/reset"), 429, "#phone-alert", views.RateLimitedText},
		"reset 404":            {func(e *notifsEnv) { e.seedSetUp(); e.n.resetErr = &platform.NotifsError{Status: 404} }, hx("/notify/ntfy/reset"), 409, "#phone-alert", views.NtfyNotSetUpText},
		"reset 500":            {func(e *notifsEnv) { e.seedSetUp(); e.n.resetErr = &platform.NotifsError{Status: 500} }, hx("/notify/ntfy/reset"), 500, "#phone-alert", views.NotifyUnavailableText},
		"test before setup":    {nil, hx("/notify/ntfy/test"), 409, "#test-status", views.NtfyNotSetUpText},
		"test store":           {func(e *notifsEnv) { e.seedSetUp(); e.store.failPhone = boom }, hx("/notify/ntfy/test"), 500, "#phone-alert", views.PhoneInternalText},
		"test no key":          {func(e *notifsEnv) { e.seedSetUp(); e.srv.Notifs = nil }, hx("/notify/ntfy/test"), 500, "#phone-alert", views.NotifyUnavailableText},
		"test relayed 429":     {func(e *notifsEnv) { e.seedSetUp(); e.n.sendErrs = []error{&platform.NotifsError{Status: 429}} }, hx("/notify/ntfy/test"), 429, "#test-status", views.RateLimitedText},
		"test no destination": {func(e *notifsEnv) {
			e.seedSetUp()
			e.n.sendErrs = []error{&platform.NotifsError{Status: 422, Message: platform.MsgNoDestMatched}}
		}, hx("/notify/ntfy/test"), 409, "#test-status", views.NtfyNotSetUpText},
		"test 500":            {func(e *notifsEnv) { e.seedSetUp(); e.n.sendErrs = []error{&platform.NotifsError{Status: 500}} }, hx("/notify/ntfy/test"), 500, "#phone-alert", views.NotifyUnavailableText},
		"test local cooldown": {func(e *notifsEnv) { e.seedSetUp(); e.do(hx("/notify/ntfy/test")) }, hx("/notify/ntfy/test"), 429, "#test-status", views.RateLimitedText},
	}
	for name, c := range rows {
		e := newNotifsEnv(t, "demo")
		if c.prep != nil {
			c.prep(e)
		}
		rec := e.do(c.r)
		mustErrorFragment(t, name, rec, c.status, c.target, c.msg)
		if got := rec.Header().Get("Cache-Control"); got != "no-store" {
			t.Errorf("%s: Cache-Control = %q, want no-store", name, got)
		}
		noFocusTwice(t, name, rec.Body.String())
	}
}

func TestNoteAndTaskUseTheSameNormalisedIdentity(t *testing.T) {
	hn := newHarness(t)
	h := formHeaders(map[string]string{"HX-Request": "true", "X-Test-Email": "  Mixed.Case@Example.TEST "})
	if rec := hn.do(req{method: "POST", path: "/notes", body: "text=hi", header: h}); rec.Code != 200 {
		t.Fatalf("POST /notes = %d", rec.Code)
	}
	if len(hn.store.items) != 1 || hn.store.items[0].CreatedBy != "mixed.case@example.test" {
		t.Fatalf("note created_by = %+v, want the trimmed lower-cased identity", hn.store.items)
	}
}

func TestTaskRefusesAWhitespaceOnlyIdentity(t *testing.T) {
	hn := newHarness(t)
	rec := hn.do(req{method: "POST", path: "/tasks", header: formHeaders(map[string]string{"HX-Request": "true", "X-Test-Email": "   "})})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("POST /tasks = %d, want 401", rec.Code)
	}
	if len(hn.queue.calls) != 0 {
		t.Error("a whitespace-only identity queued a task")
	}
}
