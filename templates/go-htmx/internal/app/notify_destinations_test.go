package app

import (
	"context"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/views"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/platform"
)

const (
	otherEmail    = "other@example.test"
	discordURL    = "https://discord.com/api/webhooks/777/distinct-discord-token"
	webhookURL    = "https://hooks.example.net/in/distinct-webhook-path"
	seedURLMarker = "distinct-"
)

// hxForm is a same-origin htmx form POST with a urlencoded body.
func hxForm(path string, v url.Values) req {
	r := hx(path)
	r.body = v.Encode()
	return r
}

func addForm(kind, label, rawURL string) url.Values {
	return url.Values{"kind": {kind}, "label": {label}, "url": {rawURL}}
}

// seedDest stores a destination row directly (the store holds no address, only the hint) and returns its id.
func (e *notifsEnv) seedDest(email, kind, label, hint string, notifsID int64, stale bool) int64 {
	e.store.mu.Lock()
	defer e.store.mu.Unlock()
	e.store.nextDestID++
	e.store.dests = append(e.store.dests, destRow{id: e.store.nextDestID, notifsID: notifsID, email: email, kind: kind, label: label, hint: hint, stale: stale})
	return e.store.nextDestID
}

// destFixture is the viewer's two destinations (the target Alpha and Beta, stale) plus one that belongs to someone else.
type destFixture struct{ target, stale, foreign int64 }

func (e *notifsEnv) seedFixture() destFixture {
	e.seedSetUp()
	return destFixture{
		target:  e.seedDest(testEmail, "discord", "Alpha", "abc", 501, false),
		stale:   e.seedDest(testEmail, "webhook", "Beta", "xyz", 502, true),
		foreign: e.seedDest(otherEmail, "discord", "Secretive", "zzz", 503, false),
	}
}

func idStr(id int64) string { return strconv.FormatInt(id, 10) }

// destPathOf is the route of one destination action.
func destPathOf(id int64, action string) string {
	return "/notify/destinations/" + idStr(id) + "/" + action
}

// rowOf is one destination row's li, from its opening tag to the first closing li.
func rowOf(t *testing.T, body string, id int64) string {
	t.Helper()
	start := strings.Index(body, `<li id="dest-`+idStr(id)+`"`)
	if start < 0 {
		t.Fatalf("row dest-%d is missing from %s", id, body)
	}
	end := strings.Index(body[start:], "</li>")
	if end < 0 {
		t.Fatalf("row dest-%d has no end", id)
	}
	return body[start : start+end]
}

// mainPart is the response before its first out-of-band element, i.e. what lands in the target.
func mainPart(body string) string {
	if i := strings.Index(body, `hx-swap-oob=`); i >= 0 {
		if j := strings.LastIndex(body[:i], "<"); j >= 0 {
			return body[:j]
		}
	}
	return body
}

// section returns the part of s between the first occurrence of from and the next occurrence of to after it.
func section(t *testing.T, s, from, to string) string {
	t.Helper()
	i := strings.Index(s, from)
	if i < 0 {
		t.Fatalf("%q not found in %s", from, s)
	}
	j := strings.Index(s[i:], to)
	if j < 0 {
		return s[i:]
	}
	return s[i : i+j]
}

func TestDestinationRoutesAreNotFoundWhenNotifsIsOff(t *testing.T) {
	hn := newHarness(t)
	for _, c := range []req{
		hx("/notify/destinations"), hx("/notify/destinations/1/check"), hx("/notify/destinations/1/test"), hx("/notify/destinations/1/remove"),
		{method: "GET", path: "/notify/destinations/1/remove-confirm"},
	} {
		if rec := hn.do(c); rec.Code != 404 {
			t.Errorf("%s %s = %d, want 404", c.method, c.path, rec.Code)
		}
	}
}

func TestDestinationRoutesRejectWrongMethods(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	for _, c := range []struct{ method, path, allow string }{
		{"GET", "/notify/destinations", "POST"}, {"GET", "/notify/destinations/1/check", "POST"},
		{"GET", "/notify/destinations/1/test", "POST"}, {"GET", "/notify/destinations/1/remove", "POST"},
		{"POST", "/notify/destinations/1/remove-confirm", "GET"}, {"DELETE", "/notify/destinations/1/remove", "POST"},
	} {
		rec := e.do(req{method: c.method, path: c.path, header: formHeaders(nil)})
		if rec.Code != 405 || rec.Header().Get("Allow") != c.allow {
			t.Errorf("%s %s = %d, Allow %q, want 405 with %q", c.method, c.path, rec.Code, rec.Header().Get("Allow"), c.allow)
		}
	}
}

func TestNotifyFragmentListsOnlyTheViewersDestinationsWithoutAddresses(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	for _, path := range []string{"/notify", "/notify?setup=hidden", "/"} {
		body := mustCode(t, path, e.get(path), 200)
		a, b := rowOf(t, body, f.target), rowOf(t, body, f.stale)
		mustContain(t, "row a", a, "Alpha", "discord · abc", `aria-label="Send test to Alpha"`, `aria-label="Remove destination Alpha"`)
		mustNotContain(t, "row a", a, "stale")
		mustContain(t, "row b", b, "Beta", "webhook · xyz · stale, not used", `aria-label="Check again: Beta"`, `aria-label="Remove destination Beta"`)
		mustNotContain(t, "row b", b, "Send test")
		mustNotContain(t, path, body, "Secretive", "zzz", `id="dest-`+idStr(f.foreign)+`"`, "discord.com", "example.net")
		mustContain(t, path, body, `id="dest-kind"`, `id="dest-label"`, `id="dest-url"`, `data-busy-lock`)
	}
}

func TestDiscordCreateRendersTheRowFocusesTheLabelAndNeverEchoesTheAddress(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	rec := e.do(hxForm("/notify/destinations", addForm("discord", "  Family  ", discordURL)))
	body := mustCode(t, "create", rec, 200)
	if rec.Header().Get("X-App-Fragment") != "1" || rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("HX-Reswap") != "" {
		t.Errorf("headers = %v", rec.Header())
	}
	mustContain(t, "create", body, "Family", "discord · ken", `<p id="destinations-status" hx-swap-oob="innerHTML">`, `id="destinations-indicator"`, views.DestAddedText+"</p>")
	mustNotContain(t, "create", body, discordURL, seedURLMarker, `id="secret-slot"`)
	if !regexp.MustCompile(`<input[^>]*id="dest-label"[^>]*\bautofocus\b`).MatchString(body) {
		t.Errorf("#dest-label lacks autofocus: %s", body)
	}
	noFocusTwice(t, "discord create", body)
	if len(e.store.dests) != 1 || e.store.dests[0].label != "Family" || e.store.dests[0].hint != "ken" {
		t.Errorf("stored = %+v", e.store.dests)
	}
	if e.n.createCount() != 1 || e.n.createIn[0].Secrets["webhook_url"] != discordURL || e.n.createIn[0].Type != "discord" {
		t.Errorf("remote create = %+v", e.n.createIn)
	}
	for _, path := range []string{"/", "/notify"} {
		mustNotContain(t, path, e.get(path).Body.String(), discordURL, seedURLMarker)
	}
	if strings.Contains(e.logs.String(), seedURLMarker) {
		t.Errorf("the address was logged: %s", e.logs.String())
	}
}

func TestWebhookCreateShowsTheSigningSecretOnceOnlyInTheSecretSlot(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.seedSetUp()
	rec := e.do(hxForm("/notify/destinations", addForm("webhook", "Home server", webhookURL)))
	body := mustCode(t, "create", rec, 200)
	if len(e.n.createIn) != 1 || e.n.createIn[0].Secrets["signing_secret"] == "" || e.n.createIn[0].Secrets["url"] != webhookURL {
		t.Fatalf("remote create = %+v", e.n.createIn)
	}
	secret := e.n.createIn[0].Secrets["signing_secret"]
	i := strings.Index(body, `<div id="secret-slot" hx-swap-oob="innerHTML">`)
	if i < 0 {
		t.Fatalf("no #secret-slot OOB: %s", body)
	}
	main, slot := body[:i], body[i:]
	mustContain(t, "slot", slot, secret, `<h2 id="secret-h" tabindex="-1" autofocus>Signing secret for Home server</h2>`, "Copy signing secret",
		`data-copy="`+secret+`"`, `data-status="destinations-status"`, "data-dismiss", views.WebhookSecretOnceHint)
	mustNotContain(t, "main", main, secret, webhookURL, seedURLMarker)
	mustNotContain(t, "body", body, webhookURL)
	if n := strings.Count(body, "autofocus"); n != 1 {
		t.Errorf("autofocus count = %d, want 1 (the secret heading only): %s", n, body)
	}
	noFocusTwice(t, "webhook create", body)
	mustContain(t, "body", body, views.DestAddedText, `aria-expanded="false"`, "Show setup again")
	for _, path := range []string{"/", "/notify", "/notify?setup=hidden"} {
		mustNotContain(t, path, e.get(path).Body.String(), secret)
	}
	if strings.Contains(e.logs.String(), secret) || strings.Contains(e.logs.String(), seedURLMarker) {
		t.Errorf("a secret or address was logged: %s", e.logs.String())
	}
}

func TestEleventhDestinationIsRefusedWith409(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	for i := 0; i < maxDestinations; i++ {
		e.seedDest(testEmail, "discord", "d"+strconv.Itoa(i), "abc", int64(900+i), false)
	}
	rec := e.do(hxForm("/notify/destinations", addForm("discord", "Eleven", discordURL)))
	mustErrorFragment(t, "11th", rec, 409, "#phone-alert", views.DestLimitText)
	if e.n.createCount() != 0 || len(e.store.dests) != maxDestinations {
		t.Errorf("created %d remote, %d stored", e.n.createCount(), len(e.store.dests))
	}
}

func TestDestinationFieldErrorsAreOOBOnlyAndKeepTheDraft(t *testing.T) {
	cases := map[string]struct {
		kind, label, url string
		labelErr, urlErr bool
	}{
		"private address":  {"webhook", "Home", "https://10.0.0.1/x", false, true},
		"loopback":         {"discord", "Home", "https://127.0.0.1/api/webhooks/1/x", false, true},
		"not discord":      {"discord", "Home", "https://example.com/hook", false, true},
		"http scheme":      {"webhook", "Home", "http://example.com/hook", false, true},
		"empty label":      {"webhook", "   ", webhookURL, true, false},
		"long label":       {"webhook", strings.Repeat("x", 51), webhookURL, true, false},
		"both bad":         {"webhook", "", "nope", true, true},
		"unknown kind":     {"smtp", "Home", webhookURL, false, true},
		"missing url":      {"webhook", "Home", "", false, true},
		"label with a tab": {"webhook", "a\tb", webhookURL, true, false},
	}
	for name, c := range cases {
		e := newNotifsEnv(t, "demo")
		f := e.seedFixture()
		rec := e.do(hxForm("/notify/destinations", addForm(c.kind, c.label, c.url)))
		body := mustCode(t, name, rec, 422)
		if rec.Header().Get("X-App-Fragment") != "1" || rec.Header().Get("HX-Retarget") != "#phone-alert" || rec.Header().Get("HX-Reswap") != "innerHTML" {
			t.Errorf("%s headers = %v", name, rec.Header())
		}
		if strings.TrimSpace(mainPart(body)) != "" {
			t.Errorf("%s has main content: %q", name, mainPart(body))
		}
		mustNotContain(t, name, body, `id="phone-alert"`, `class="alert"`, "Alpha", "Beta", `id="dest-`+idStr(f.target)+`"`)
		mustContain(t, name, body, `<div id="dest-label-msg" hx-swap-oob="innerHTML">`, `<div id="dest-url-msg" hx-swap-oob="innerHTML">`)
		labelInput := regexp.MustCompile(`<input[^>]*id="dest-label"[^>]*>`).FindString(body)
		urlInput := regexp.MustCompile(`<input[^>]*id="dest-url"[^>]*>`).FindString(body)
		if (labelInput != "") != c.labelErr || (urlInput != "") != c.urlErr {
			t.Errorf("%s re-rendered label %v url %v, want %v %v", name, labelInput != "", urlInput != "", c.labelErr, c.urlErr)
		}
		if c.labelErr {
			mustContain(t, name, labelInput, `aria-invalid="true"`, `data-focus`, `aria-describedby="dest-label-msg"`)
			mustContain(t, name, body, views.DestLabelErrText)
		} else {
			mustNotContain(t, name, body, `id="dest-label-err">`+views.DestLabelErrText)
		}
		if c.urlErr {
			mustContain(t, name, urlInput, `aria-invalid="true"`, `aria-describedby="dest-url-msg"`)
			mustContain(t, name, body, `class="fielderr" id="dest-url-err"`)
			if c.labelErr && strings.Contains(urlInput, "data-focus") {
				t.Errorf("%s: data-focus is on the url input too: %s", name, urlInput)
			}
			if !c.labelErr && !strings.Contains(urlInput, "data-focus") {
				t.Errorf("%s: the first invalid input (url) lacks data-focus", name)
			}
			mustContain(t, name, urlInput, `value="`+strings.ReplaceAll(c.url, "&", "&amp;")+`"`)
		}
		if n := strings.Count(body, "data-focus"); n != 1 {
			t.Errorf("%s has %d data-focus targets, want 1", name, n)
		}
		if e.n.createCount() != 0 || len(e.store.dests) != 3 {
			t.Errorf("%s wrote something", name)
		}
	}
}

func TestDestinationFieldErrorSequenceRestoresTheValidContainer(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	first := mustCode(t, "url error", e.do(hxForm("/notify/destinations", addForm("webhook", "Home", "https://10.0.0.1/x"))), 422)
	urlMsg := section(t, first, `<div id="dest-url-msg"`, "</div>")
	mustContain(t, "url error", urlMsg, `<p class="fielderr" id="dest-url-err">`+views.DestURLInvalidText)
	mustNotContain(t, "url error", urlMsg, `id="dest-url-hint"`)

	second := mustCode(t, "label error", e.do(hxForm("/notify/destinations", addForm("webhook", "", webhookURL))), 422)
	urlMsg = section(t, second, `<div id="dest-url-msg"`, "</div></div>")
	mustContain(t, "label error", urlMsg, `id="dest-url-hint"`, `id="dest-url-hint-webhook"`, views.DestHintWebhookText, views.DestHintDiscordText)
	mustNotContain(t, "label error", urlMsg, "fielderr")
	if !regexp.MustCompile(`id="dest-url-hint"[^>]*\bhidden\b`).MatchString(urlMsg) || regexp.MustCompile(`id="dest-url-hint-webhook"[^>]*\bhidden\b`).MatchString(urlMsg) {
		t.Errorf("hints follow the submitted kind (webhook): %s", urlMsg)
	}
	mustContain(t, "label error", second, `<p class="fielderr" id="dest-label-err">`+views.DestLabelErrText)
	mustNotContain(t, "label error", second, `<input id="dest-url"`)
	if regexp.MustCompile(`<input[^>]*id="dest-url"`).MatchString(second) {
		t.Errorf("the valid url input was re-rendered: %s", second)
	}
}

func TestDeliveryApiAddressRefusalsAreFieldErrors(t *testing.T) {
	for name, c := range map[string]struct{ msg, want string }{
		"not public": {"url must resolve to public addresses", views.DestURLNotPublicText},
		"invalid":    {"bad url", views.DestURLInvalidText},
	} {
		e := newNotifsEnv(t, "demo")
		e.n.createErr = &platform.NotifsError{Status: 400, Message: c.msg}
		rec := e.do(hxForm("/notify/destinations", addForm("webhook", "Home", webhookURL)))
		body := mustCode(t, name, rec, 422)
		mustContain(t, name, body, c.want, `aria-invalid="true"`, `value="`+webhookURL+`"`)
		if strings.TrimSpace(mainPart(body)) != "" || len(e.store.dests) != 0 {
			t.Errorf("%s: main %q, stored %d", name, mainPart(body), len(e.store.dests))
		}
	}
}

func TestDestinationCreateFailures(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.n.createErr = &platform.NotifsError{Status: 500}
	mustErrorFragment(t, "remote 500", e.do(hxForm("/notify/destinations", addForm("discord", "Home", discordURL))), 500, "#phone-alert", views.NotifyUnavailableText)

	e = newNotifsEnv(t, "demo")
	e.srv.Notifs = nil
	mustErrorFragment(t, "no key", e.do(hxForm("/notify/destinations", addForm("discord", "Home", discordURL))), 500, "#phone-alert", views.NotifyUnavailableText)

	// A local insert failing after the remote create removes the remote destination again.
	e = newNotifsEnv(t, "demo")
	e.store.failInsert = errBoom
	mustErrorFragment(t, "insert", e.do(hxForm("/notify/destinations", addForm("discord", "Home", discordURL))), 500, "#phone-alert", views.PhoneInternalText)
	if got := e.n.deletedIDs(); len(got) != 1 || got[0] != 101 {
		t.Errorf("orphan cleanup deleted %v, want [101]", got)
	}
	if strings.Contains(e.logs.String(), seedURLMarker) {
		t.Error("the address was logged")
	}
}

func TestDestinationCreateRollsBackWhenTheCommitFails(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.store.failCommit = errBoom
	mustErrorFragment(t, "commit", e.do(hxForm("/notify/destinations", addForm("discord", "Home", discordURL))), 500, "#phone-alert", views.PhoneInternalText)
	if got := e.n.deletedIDs(); len(got) != 1 || got[0] != 101 {
		t.Errorf("orphan cleanup deleted %v, want [101]", got)
	}
	if len(e.store.dests) != 0 {
		t.Errorf("stored = %+v, want the insert rolled back", e.store.dests)
	}
}

func TestFailedOrphanCleanupIsLoggedWithTheRemoteIDAndStillAnswers500(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.store.failInsert = errBoom
	e.n.deleteErr = &platform.NotifsError{Status: 502, Message: "upstream secret detail"}
	mustErrorFragment(t, "cleanup", e.do(hxForm("/notify/destinations", addForm("discord", "Home", discordURL))), 500, "#phone-alert", views.PhoneInternalText)
	logs := e.logs.String()
	mustContain(t, "logs", logs, "notify cleanup failed", `step="delete orphan destination"`, "status=502", "notifs_id=101")
	mustNotContain(t, "logs", logs, seedURLMarker, "upstream secret detail")
}

func TestCreateStoresTheRowWhenTheRequestIsCancelledMidCreate(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	e.n.onCreate = cancel // the client goes away while the remote destination is being created
	r := hxForm("/notify/destinations", addForm("webhook", "Home", webhookURL))
	r.ctx = ctx
	e.do(r) // the response cannot reach the gone client (rendering stops on the cancelled context); the writes must still land
	if ctx.Err() == nil {
		t.Fatal("the request context was never cancelled")
	}
	// A regression to the request context would roll the insert back at commit and delete the remote destination.
	if len(e.store.dests) != 1 || len(e.n.deletedIDs()) != 0 || e.n.createCount() != 1 {
		t.Errorf("stored %d, remote deleted %v, remote creates %d: the create must complete", len(e.store.dests), e.n.deletedIDs(), e.n.createCount())
	}
}

func TestTwoParallelCreatesAtNineGiveOneSuccessAndOneLimit(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.seedSetUp()
	for i := 0; i < maxDestinations-1; i++ {
		e.seedDest(testEmail, "discord", "d"+strconv.Itoa(i), "abc", int64(900+i), false)
	}
	codes := make([]int, 2)
	var wg sync.WaitGroup
	for i := range codes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = e.do(hxForm("/notify/destinations", addForm("discord", "Parallel", discordURL))).Code
		}()
	}
	wg.Wait()
	if !(codes[0] == 200 && codes[1] == 409) && !(codes[0] == 409 && codes[1] == 200) {
		t.Errorf("codes = %v, want one 200 and one 409", codes)
	}
	if len(e.store.dests) != maxDestinations || e.n.createCount() != 1 {
		t.Errorf("stored %d, remote creates %d, want %d and 1", len(e.store.dests), e.n.createCount(), maxDestinations)
	}
}

func TestWebhookCreateWithAFailingFollowUpReadStillShowsTheSecret(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.store.failCounts = errBoom
	rec := e.do(hxForm("/notify/destinations", addForm("webhook", "Home", webhookURL)))
	body := mustCode(t, "create", rec, 200)
	if rec.Header().Get("HX-Reswap") != "none" || rec.Header().Get("X-App-Fragment") != "1" {
		t.Errorf("headers = %v", rec.Header())
	}
	secret := e.n.createIn[0].Secrets["signing_secret"]
	mustContain(t, "create", body, `id="secret-slot" hx-swap-oob="innerHTML"`, secret, `id="phone-alert" role="alert" hx-swap-oob="innerHTML"`, views.PhoneRefreshFailedText)
	mustNotContain(t, "create", body, "<ul")
	if len(e.store.dests) != 1 {
		t.Error("the destination was not stored")
	}
	if strings.Contains(e.logs.String(), secret) {
		t.Error("the secret was logged")
	}
}

func TestAnotherPersonsDestinationIs404EverywhereAndDeletesNothing(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	for name, r := range map[string]req{
		"check":          hx(destPathOf(f.foreign, "check")),
		"test":           hx(destPathOf(f.foreign, "test")),
		"remove":         hx(destPathOf(f.foreign, "remove")),
		"remove-confirm": hxGet(destPathOf(f.foreign, "remove-confirm")),
	} {
		rec := e.do(r)
		mustErrorFragment(t, name, rec, 404, "#phone-alert", views.DestNotFoundText)
		mustContain(t, name, rec.Body.String(), `<li id="dest-`+idStr(f.foreign)+`" hx-swap-oob="delete"></li>`, `data-focus-id="phone-h"`)
		mustNotContain(t, name, rec.Body.String(), "Secretive", "Alpha", "Beta")
	}
	// A non-numeric or zero id: 404 without a row to delete, and the page keeps its own rows.
	for _, id := range []string{"abc", "0", "-3", "99999999999999999999"} {
		rec := e.do(hx("/notify/destinations/" + id + "/check"))
		mustErrorFragment(t, id, rec, 404, "#phone-alert", views.DestNotFoundText)
		mustNotContain(t, id, rec.Body.String(), `hx-swap-oob="delete"`)
		mustContain(t, id, rec.Body.String(), `data-focus-id="phone-h"`)
	}
	if len(e.store.dests) != 3 || len(e.n.deletedIDs()) != 0 || e.n.sendCount() != 0 {
		t.Error("a foreign id had a side effect")
	}
}

func TestRejectedDestinationTestMarksTheRowStaleWith409(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	e.n.sendErrs = []error{&platform.NotifsError{Status: 422, Message: platform.MsgNoPersonalDst}}
	rec := e.do(hx(destPathOf(f.target, "test")))
	body := mustCode(t, "rejected", rec, 409)
	if rec.Header().Get("HX-Retarget") != "#test-status" || rec.Header().Get("HX-Reswap") != "innerHTML" || rec.Header().Get("X-App-Fragment") != "1" {
		t.Errorf("headers = %v", rec.Header())
	}
	mustContain(t, "rejected", body, views.DestStaleText, `id="test-indicator"`, `<li id="dest-`+idStr(f.target)+`" hx-swap-oob="true">`, "stale, not used")
	row := rowOf(t, body, f.target)
	if !regexp.MustCompile(`<button[^>]*\bdata-focus\b[^>]*>Check again`).MatchString(row) {
		t.Errorf("Check again lacks data-focus: %s", row)
	}
	mustNotContain(t, "rejected", body, "Beta", "Secretive", "Send test")
	noFocusTwice(t, "rejected", body)
	if !e.store.dests[0].stale {
		t.Error("the row was not marked stale")
	}

	// A test on the now-stale row is the same 409 and sends nothing.
	sends := e.n.sendCount()
	again := e.do(hx(destPathOf(f.target, "test")))
	mustCode(t, "already stale", again, 409)
	mustContain(t, "already stale", again.Body.String(), views.DestStaleText, `hx-swap-oob="true"`)
	if e.n.sendCount() != sends {
		t.Error("a stale row was sent a test")
	}
}

func TestRejectedTestThatFindsTheDestinationGoneIs404AndDeletesTheRow(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	e.n.sendErrs = []error{&platform.NotifsError{Status: 422, Message: platform.MsgNoPersonalDst}}
	e.n.gone = map[int64]bool{501: true}
	rec := e.do(hx(destPathOf(f.target, "test")))
	mustErrorFragment(t, "gone", rec, 404, "#phone-alert", views.DestNotFoundText)
	mustContain(t, "gone", rec.Body.String(), `<li id="dest-`+idStr(f.target)+`" hx-swap-oob="delete"></li>`, `data-focus-id="phone-h"`)
	if len(e.store.dests) != 2 {
		t.Errorf("stored %d rows, want 2", len(e.store.dests))
	}
}

func TestRejectedTestThatIsStillDeliverableDoesNotStaleTheRow(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	e.n.sendErrs = []error{&platform.NotifsError{Status: 422, Message: platform.MsgNoPersonalDst}}
	e.n.lookups = map[int64]bool{501: true}
	mustErrorFragment(t, "deliverable", e.do(hx(destPathOf(f.target, "test"))), 500, "#phone-alert", views.NotifyUnavailableText)
	if e.store.dests[0].stale {
		t.Error("a good destination was marked stale")
	}
}

func TestDestinationTestSuccessCooldownAndAlternatingSuffix(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	first := mustCode(t, "first", e.do(hx(destPathOf(f.target, "test"))), 200)
	mustContain(t, "first", first, `<p id="test-status" hx-swap-oob="innerHTML">`, `id="test-indicator"`, views.DestTestSentText("Alpha")+"</p>")
	mustNotContain(t, "first", first, zwsp)
	if e.n.sendCount() != 1 || len(e.n.sends[0].PersonalDestinationIDs) != 1 || e.n.sends[0].PersonalDestinationIDs[0] != 501 {
		t.Errorf("sent %+v", e.n.sends)
	}

	rec := e.do(hx(destPathOf(f.target, "test")))
	mustErrorFragment(t, "second", rec, 429, "#test-status", views.RateLimitedText)
	if rec.Header().Get("Retry-After") != "30" {
		t.Errorf("Retry-After = %q, want 30", rec.Header().Get("Retry-After"))
	}
	mustContain(t, "second", rec.Body.String(), views.RateLimitedText+zwsp, `id="test-indicator"`)
	if body := mustCode(t, "third", e.do(hx(destPathOf(f.target, "test"))), 429); strings.Contains(body, zwsp) {
		t.Error("the third status render has the suffix again")
	}
	e.clock.advance(31 * time.Second)
	mustCode(t, "after cooldown", e.do(hx(destPathOf(f.target, "test"))), 200)
	if e.n.sendCount() != 2 {
		t.Errorf("sent %d, want 2", e.n.sendCount())
	}
}

func TestDestinationTestFailures(t *testing.T) {
	for name, c := range map[string]struct {
		err    error
		status int
		target string
		msg    string
	}{
		"relayed 429": {&platform.NotifsError{Status: 429}, 429, "#test-status", views.RateLimitedText},
		"500":         {&platform.NotifsError{Status: 500}, 500, "#phone-alert", views.NotifyUnavailableText},
		"other 422":   {&platform.NotifsError{Status: 422, Message: "something else"}, 500, "#phone-alert", views.NotifyUnavailableText},
	} {
		e := newNotifsEnv(t, "demo")
		f := e.seedFixture()
		e.n.sendErrs = []error{c.err}
		rec := e.do(hx(destPathOf(f.target, "test")))
		mustErrorFragment(t, name, rec, c.status, c.target, c.msg)
		if rec.Header().Get("Retry-After") != "" {
			t.Errorf("%s carries Retry-After", name)
		}
		if e.store.dests[0].stale {
			t.Errorf("%s staled the row", name)
		}
	}
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	e.srv.Notifs = nil
	mustErrorFragment(t, "no key", e.do(hx(destPathOf(f.target, "test"))), 500, "#phone-alert", views.NotifyUnavailableText)
	e = newNotifsEnv(t, "demo")
	f = e.seedFixture()
	e.n.sendErrs = []error{&platform.NotifsError{Status: 422, Message: platform.MsgNoPersonalDst}}
	e.n.lookupErr = &platform.NotifsError{Status: 500}
	mustErrorFragment(t, "lookup", e.do(hx(destPathOf(f.target, "test"))), 500, "#phone-alert", views.NotifyUnavailableText)
}

func TestCheckOutcomes(t *testing.T) {
	focusOn := func(body string, id int64, button string) bool {
		row := rowOf(t, body, id)
		return regexp.MustCompile(`<button[^>]*\bdata-focus\b[^>]*>` + button).MatchString(row)
	}

	// Cleared: the row is no longer stale and its Send test has focus.
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	e.n.lookups = map[int64]bool{502: true}
	rec := e.do(hx(destPathOf(f.stale, "check")))
	body := mustCode(t, "cleared", rec, 200)
	mustContain(t, "cleared", body, views.DestWorkingText, "Beta")
	mustNotContain(t, "cleared", rec.Body.String(), "stale, not used")
	if !focusOn(body, f.stale, "Send test") || e.store.dests[1].stale {
		t.Errorf("cleared: focus or store wrong: %s", body)
	}
	noFocusTwice(t, "cleared", body)

	// Still stale: 200 (never 409), the row stays stale and Check again has focus.
	e = newNotifsEnv(t, "demo")
	f = e.seedFixture()
	rec = e.do(hx(destPathOf(f.stale, "check")))
	body = mustCode(t, "still stale", rec, 200)
	mustContain(t, "still stale", body, views.DestStillStaleText, "stale, not used")
	if !focusOn(body, f.stale, "Check again") || !e.store.dests[1].stale {
		t.Errorf("still stale: focus or store wrong: %s", body)
	}
	if rec.Header().Get("HX-Retarget") != "" || rec.Header().Get("HX-Reswap") != "" {
		t.Errorf("a check never retargets: %v", rec.Header())
	}

	// Gone: the row is deleted, the heading marker is the focus target.
	e = newNotifsEnv(t, "demo")
	f = e.seedFixture()
	e.n.gone = map[int64]bool{502: true}
	body = mustCode(t, "gone", e.do(hx(destPathOf(f.stale, "check"))), 200)
	mustContain(t, "gone", body, views.DestRemovedText, `data-focus-id="phone-h"`, "Alpha")
	mustNotContain(t, "gone", body, "Beta", "data-focus>")
	if len(e.store.dests) != 2 || strings.Count(body, "data-focus") != 1 {
		t.Errorf("gone: stored %d, focus markers %d", len(e.store.dests), strings.Count(body, "data-focus"))
	}
	if len(e.n.deletedIDs()) != 0 {
		t.Error("a gone destination was deleted on notifs again")
	}

	// A non-stale row: unchanged, no notifier call, its Send test has focus.
	e = newNotifsEnv(t, "demo")
	f = e.seedFixture()
	var lookups atomic.Int32
	e.n.onLookup = func() { lookups.Add(1) }
	body = mustCode(t, "not stale", e.do(hx(destPathOf(f.target, "check"))), 200)
	mustContain(t, "not stale", body, views.DestAlreadyWorkingText)
	if !focusOn(body, f.target, "Send test") || lookups.Load() != 0 {
		t.Errorf("not stale: focus %v, lookups %d", focusOn(body, f.target, "Send test"), lookups.Load())
	}
}

func TestCheckFailures(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	e.n.lookupErr = &platform.NotifsError{Status: 500}
	mustErrorFragment(t, "lookup 500", e.do(hx(destPathOf(f.stale, "check"))), 500, "#phone-alert", views.NotifyUnavailableText)

	e = newNotifsEnv(t, "demo")
	f = e.seedFixture()
	e.srv.Notifs = nil
	mustErrorFragment(t, "no key", e.do(hx(destPathOf(f.stale, "check"))), 500, "#phone-alert", views.NotifyUnavailableText)

	e = newNotifsEnv(t, "demo")
	f = e.seedFixture()
	e.store.failDelete = errBoom
	e.n.gone = map[int64]bool{502: true}
	mustErrorFragment(t, "delete store", e.do(hx(destPathOf(f.stale, "check"))), 500, "#phone-alert", views.PhoneInternalText)

	// A concurrent delete between the read and the write is a 404.
	e = newNotifsEnv(t, "demo")
	f = e.seedFixture()
	e.n.lookups = map[int64]bool{502: true}
	e.n.onLookup = func() { e.store.mu.Lock(); e.store.removeDestLocked(f.stale); e.store.mu.Unlock() }
	mustErrorFragment(t, "concurrent delete", e.do(hx(destPathOf(f.stale, "check"))), 404, "#phone-alert", views.DestNotFoundText)
}

func TestRemoveConfirmAndRemove(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	confirm := mustCode(t, "confirm", e.get(destPathOf(f.stale, "remove-confirm")), 200)
	mustContain(t, "confirm", confirm, `class="alert confirm"`, `data-opener="dest-`+idStr(f.stale)+`-remove"`, "Remove destination Beta?", views.DestRemoveNote, "Yes, remove",
		`hx-post="`+destPathOf(f.stale, "remove")+`"`, `hx-target="#phone-body"`, `hx-sync="#phone-body:queue last"`, `data-alert="phone-alert"`)
	if strings.Count(confirm, `class="alert confirm"`) != 1 || strings.Count(confirm, "autofocus") != 1 {
		t.Errorf("confirm has the wrong shape: %s", confirm)
	}
	if !regexp.MustCompile(`<button[^>]*data-cancel[^>]*autofocus|<button[^>]*autofocus[^>]*data-cancel`).MatchString(confirm) ||
		!regexp.MustCompile(`<button[^>]*data-busy-lock[^>]*>Yes, remove`).MatchString(confirm) {
		t.Errorf("Cancel/Yes, remove attributes: %s", confirm)
	}

	// Both Remove buttons open the confirm in the one persistent slot, so a second replaces the first.
	page := e.get("/").Body.String()
	for _, id := range []int64{f.target, f.stale} {
		btn := regexp.MustCompile(`<button[^>]*id="dest-` + idStr(id) + `-remove"[^>]*>`).FindString(page)
		mustContain(t, "remove button", btn, `hx-target="#confirm-slot"`, `hx-swap="innerHTML"`, `hx-sync="#confirm-slot:replace"`, `data-alert="phone-alert"`)
	}
	slot := strings.Index(page, `id="confirm-slot"`)
	if slot < strings.Index(page, `id="phone-body"`) || strings.Contains(section(t, page, `id="phone-body"`, `id="test-status"`), `id="confirm-slot"`) {
		t.Error("#confirm-slot is not outside #phone-body")
	}

	rec := e.do(hx(destPathOf(f.stale, "remove")))
	body := mustCode(t, "remove", rec, 200)
	mustContain(t, "remove", body, `<div id="confirm-slot" hx-swap-oob="innerHTML"></div>`, `data-focus-id="phone-h"`, "Alpha")
	mustNotContain(t, "remove", body, "Beta", "data-focus>")
	if got := e.n.deletedIDs(); len(got) != 1 || got[0] != 502 || len(e.store.dests) != 2 {
		t.Errorf("deleted %v, stored %d", got, len(e.store.dests))
	}
	noFocusTwice(t, "remove", body)

	// Removing it again is a 404 that deletes the (already gone) row on the page.
	rec = e.do(hx(destPathOf(f.stale, "remove")))
	mustErrorFragment(t, "again", rec, 404, "#phone-alert", views.DestNotFoundText)
}

func TestRemoveTreatsARemote404AsAlreadyGoneAndKeepsTheRowOnOtherFailures(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	e.n.deleteErr = &platform.NotifsError{Status: 404}
	mustCode(t, "remote 404", e.do(hx(destPathOf(f.target, "remove"))), 200)
	if len(e.store.dests) != 2 {
		t.Errorf("stored %d, want 2", len(e.store.dests))
	}

	e = newNotifsEnv(t, "demo")
	f = e.seedFixture()
	e.n.deleteErr = &platform.NotifsError{Status: 500}
	mustErrorFragment(t, "remote 500", e.do(hx(destPathOf(f.target, "remove"))), 500, "#phone-alert", views.NotifyUnavailableText)
	if len(e.store.dests) != 3 {
		t.Error("the row was removed although the remote delete failed")
	}

	e = newNotifsEnv(t, "demo")
	f = e.seedFixture()
	e.store.failDelete = errBoom
	mustErrorFragment(t, "local delete", e.do(hx(destPathOf(f.target, "remove"))), 500, "#phone-alert", views.PhoneInternalText)

	e = newNotifsEnv(t, "demo")
	f = e.seedFixture()
	e.srv.Notifs = nil
	mustErrorFragment(t, "no key", e.do(hx(destPathOf(f.target, "remove"))), 500, "#phone-alert", views.NotifyUnavailableText)
}

func TestCompletedDestinationMutationsWithAFailingReadUseTheReadFailureShape(t *testing.T) {
	for name, run := range map[string]func(e *notifsEnv, f destFixture) *httptest.ResponseRecorder{
		"check": func(e *notifsEnv, f destFixture) *httptest.ResponseRecorder {
			e.n.lookups = map[int64]bool{502: true}
			return e.do(hx(destPathOf(f.stale, "check")))
		},
		"remove": func(e *notifsEnv, f destFixture) *httptest.ResponseRecorder {
			return e.do(hx(destPathOf(f.target, "remove")))
		},
		"create": func(e *notifsEnv, f destFixture) *httptest.ResponseRecorder {
			return e.do(hxForm("/notify/destinations", addForm("discord", "New", discordURL)))
		},
	} {
		e := newNotifsEnv(t, "demo")
		f := e.seedFixture()
		e.store.failCounts = errBoom
		rec := run(e, f)
		body := mustCode(t, name, rec, 200)
		if rec.Header().Get("HX-Reswap") != "none" {
			t.Errorf("%s HX-Reswap = %q", name, rec.Header().Get("HX-Reswap"))
		}
		mustContain(t, name, body, views.PhoneRefreshFailedText)
		mustNotContain(t, name, body, "<ul", "Alpha", "Beta")
	}
}

func TestDestinationPostsWithoutHXRequestAreRefusedBeforeAnySideEffect(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	for _, c := range []struct{ path, body string }{
		{"/notify/destinations", addForm("webhook", "Home", webhookURL).Encode()},
		{"/notify/destinations", addForm("discord", "Home", discordURL).Encode()},
		{destPathOf(f.stale, "check"), ""}, {destPathOf(f.target, "test"), ""}, {destPathOf(f.target, "remove"), ""},
	} {
		rec := e.do(req{method: "POST", path: c.path, body: c.body, header: formHeaders(nil)})
		if rec.Code != 400 || strings.TrimSpace(rec.Body.String()) != "JavaScript required" || rec.Header().Get("X-App-Fragment") != "" ||
			!strings.HasPrefix(rec.Header().Get("Content-Type"), "text/plain") {
			t.Errorf("%s = %d %q %v", c.path, rec.Code, rec.Body.String(), rec.Header())
		}
	}
	if e.n.createCount() != 0 || e.n.sendCount() != 0 || len(e.n.deletedIDs()) != 0 || len(e.store.dests) != 3 || e.store.recordMemberCalls != 0 || !e.store.dests[1].stale {
		t.Error("a refused request had a side effect")
	}
	mustCode(t, "the first real test still passes", e.do(hx(destPathOf(f.target, "test"))), 200)
}

func TestDestinationGuardRefusalsAreTextPlainAndWriteNothing(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	cross := hxForm(destPathOf(f.target, "remove"), nil)
	cross.header = formHeaders(map[string]string{"HX-Request": "true", "Origin": "https://evil.test", "Sec-Fetch-Site": "cross-site"})
	rec := e.do(cross)
	if rec.Code != 403 || rec.Header().Get("X-App-Fragment") != "" {
		t.Errorf("cross-site remove = %d %v", rec.Code, rec.Header())
	}
	if len(e.store.dests) != 3 || len(e.n.deletedIDs()) != 0 {
		t.Error("a cross-site remove deleted the row")
	}

	for _, chunk := range []bool{false, true} {
		big := hxForm("/notify/destinations", addForm("discord", "Home", discordURL))
		big.body = "kind=discord&label=Home&url=" + strings.Repeat("a", maxFormBody)
		big.chunk = chunk
		rec := e.do(big)
		if rec.Code != 413 || !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/plain") || rec.Header().Get("X-App-Fragment") != "" {
			t.Errorf("oversized create (chunked %v) = %d %v", chunk, rec.Code, rec.Header())
		}
	}
	if e.n.createCount() != 0 || len(e.store.dests) != 3 {
		t.Error("an oversized create wrote something")
	}
	if rec := e.do(req{method: "POST", path: "/notify/destinations", json: true, body: "{}", header: map[string]string{"Origin": "https://" + testHost, "Sec-Fetch-Site": "same-origin", "HX-Request": "true"}}); rec.Code != 415 {
		t.Errorf("json create = %d, want 415", rec.Code)
	}
}

func TestDestinationAddFormMarkup(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	page := e.get("/").Body.String()
	mustContain(t, "form", page, `class="destform"`, `method="post" action="/notify/destinations"`, `hx-post="/notify/destinations"`, `hx-target="#phone-body"`,
		`hx-swap="innerHTML"`, `hx-sync="#phone-body:queue last"`, `data-alert="phone-alert"`, `maxlength="2000"`, `maxlength="50"`,
		`aria-describedby="dest-label-msg"`, `aria-describedby="dest-url-msg"`, `<div id="dest-label-msg">`, `<div id="dest-url-msg">`,
		`<p class="fielderr" id="dest-label-err"></p>`, views.DestHintDiscordText, views.DestHintWebhookText)
	if !regexp.MustCompile(`<button[^>]*type="submit"[^>]*data-busy-lock[^>]*>Add`).MatchString(page) {
		t.Error("the Add button lacks data-busy-lock")
	}
	if !regexp.MustCompile(`id="dest-url-hint-webhook"[^>]*\bhidden\b`).MatchString(page) || regexp.MustCompile(`id="dest-url-hint"[^>]*\bhidden\b`).MatchString(page) {
		t.Error("only the webhook hint is hidden in the rendered form")
	}
	if strings.Count(page, "autofocus") != 0 {
		t.Error("the page steals focus on load")
	}
}

func TestEveryDestinationTriggerHasSyncAlertAndTheRightSwap(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	all := e.get("/").Body.String() + e.get(destPathOf(f.target, "remove-confirm")).Body.String()
	tags := regexp.MustCompile(`<[a-z]+ [^>]*\bhx-(?:get|post)=[^>]*>`).FindAllString(all, -1)
	if want := strings.Count(all, ` hx-get="`) + strings.Count(all, ` hx-post="`); len(tags) != want {
		t.Fatalf("scanned %d trigger tags, page has %d attributes", len(tags), want)
	}
	seen := map[string]bool{}
	for _, tag := range tags {
		if !strings.Contains(tag, "/notify/destinations") {
			continue
		}
		mustContain(t, "trigger", tag, `hx-sync="`, `data-alert="phone-alert"`)
		switch {
		case strings.Contains(tag, "remove-confirm"):
			seen["confirm"] = true
			mustContain(t, "confirm opener", tag, `hx-sync="#confirm-slot:replace"`, `hx-target="#confirm-slot"`, `hx-swap="innerHTML"`)
			mustNotContain(t, "confirm opener", tag, "data-busy-lock")
		case strings.Contains(tag, "/test"):
			seen["test"] = true
			mustContain(t, "destination test", tag, `hx-sync="#phone-body:queue last"`, `hx-swap="none"`, `data-clear-status="test-status"`)
			mustNotContain(t, "destination test", tag, "data-busy-lock", "hx-target")
		default:
			seen["post"] = true
			mustContain(t, "phone-body trigger", tag, `hx-sync="#phone-body:queue last"`, `hx-target="#phone-body"`, `hx-swap="innerHTML"`)
			if strings.Contains(tag, "/check") || strings.Contains(tag, "/remove") {
				mustContain(t, "check/remove", tag, "data-busy-lock")
			}
		}
	}
	if !seen["confirm"] || !seen["test"] || !seen["post"] {
		t.Errorf("triggers seen: %v", seen)
	}
}

func TestDestinationStatusAlternatesAcrossRegions(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	e.seedSetUp()
	first := mustCode(t, "first", e.do(hxForm("/notify/destinations", addForm("discord", "A", discordURL))), 200)
	mustContain(t, "first", first, views.DestAddedText+"</p>", `id="destinations-indicator"`)
	mustNotContain(t, "first", first, zwsp)
	second := mustCode(t, "second", e.do(hxForm("/notify/destinations", addForm("discord", "B", discordURL))), 200)
	mustContain(t, "second", second, views.DestAddedText+zwsp+"</p>", `id="destinations-indicator"`)
}

func TestEveryDestinationSuccessResponseHasAtMostOneFocusTargetAndIsNoStore(t *testing.T) {
	for name, c := range map[string]struct {
		prep func(*notifsEnv, destFixture)
		r    func(destFixture) req
	}{
		"discord create": {nil, func(destFixture) req { return hxForm("/notify/destinations", addForm("discord", "N", discordURL)) }},
		"webhook create": {nil, func(destFixture) req { return hxForm("/notify/destinations", addForm("webhook", "N", webhookURL)) }},
		"422":            {nil, func(destFixture) req { return hxForm("/notify/destinations", addForm("webhook", "", "x")) }},
		"check cleared": {func(e *notifsEnv, _ destFixture) { e.n.lookups = map[int64]bool{502: true} }, func(f destFixture) req {
			return hx(destPathOf(f.stale, "check"))
		}},
		"check still stale": {nil, func(f destFixture) req { return hx(destPathOf(f.stale, "check")) }},
		"check gone": {func(e *notifsEnv, _ destFixture) { e.n.gone = map[int64]bool{502: true} }, func(f destFixture) req {
			return hx(destPathOf(f.stale, "check"))
		}},
		"check not stale": {nil, func(f destFixture) req { return hx(destPathOf(f.target, "check")) }},
		"remove":          {nil, func(f destFixture) req { return hx(destPathOf(f.target, "remove")) }},
		"confirm":         {nil, func(f destFixture) req { return hxGet(destPathOf(f.target, "remove-confirm")) }},
		"test":            {nil, func(f destFixture) req { return hx(destPathOf(f.target, "test")) }},
		"404":             {nil, func(f destFixture) req { return hx(destPathOf(f.foreign, "check")) }},
	} {
		e := newNotifsEnv(t, "demo")
		f := e.seedFixture()
		if c.prep != nil {
			c.prep(e, f)
		}
		rec := e.do(c.r(f))
		noFocusTwice(t, name, rec.Body.String())
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s: Cache-Control = %q", name, rec.Header().Get("Cache-Control"))
		}
	}
}

func TestDestinationReadsAreScopedToTheViewer(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	f := e.seedFixture()
	r := hxGet("/notify")
	r.header["X-Test-Email"] = otherEmail
	body := mustCode(t, "other viewer", e.do(r), 200)
	mustContain(t, "other viewer", body, "Secretive")
	mustNotContain(t, "other viewer", body, "Alpha", "Beta", `id="dest-`+idStr(f.target)+`"`)
}
