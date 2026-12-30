package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/tmplgoreact/internal/platform"
)

// webpushFix is the part of the shared hub contract fixture the app tests read (the platform tests own the rest).
type webpushFix struct {
	Endpoints []struct {
		Endpoint string `json:"endpoint"`
		Accepted bool   `json:"accepted"`
	} `json:"endpoints"`
	GoodP256DH          string `json:"good_p256dh"`
	GoodAuth            string `json:"good_auth"`
	KeyEnabledPublicKey string `json:"key_enabled_public_key"`
	DisplayURLAccepted  string `json:"display_url_accepted"`
	Fingerprint         struct {
		Endpoint string `json:"endpoint"`
		Want     string `json:"want"`
	} `json:"fingerprint"`
}

func webpushFixture(t *testing.T) webpushFix {
	t.Helper()
	b, err := os.ReadFile("../platform/testdata/webpush-contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var f webpushFix
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	return f
}

const bobEmail = "bob@example.test"

// registerBody is the POST /api/notify/webpush body; replaces 0 omits the field.
func registerBody(fx webpushFix, endpoint, device string, replaces int64) string {
	m := map[string]any{
		"subscription": map[string]any{"endpoint": endpoint, "keys": map[string]string{"p256dh": fx.GoodP256DH, "auth": fx.GoodAuth}},
		"device":       device,
	}
	if replaces != 0 {
		m["replaces"] = replaces
	}
	b, err := json.Marshal(m)
	if err != nil {
		panic(err)
	}
	return string(b)
}

type pushResp struct {
	Destination struct {
		ID          int64  `json:"id"`
		Kind        string `json:"kind"`
		Label       string `json:"label"`
		Hint        string `json:"hint"`
		Stale       bool   `json:"stale"`
		Fingerprint string `json:"fingerprint"`
		Expired     *bool  `json:"expired"`
	} `json:"destination"`
	Phone *struct {
		Destinations int `json:"destinations"`
	} `json:"phone"`
}

func fpOf(endpoint string) string { return platform.EndpointFingerprint(endpoint) }

// pushEnv is a notifs harness with the fixture loaded. Seeded rows stay below id 100 (the fake's next insert id) and the
// fake hub hands out ids from 901.
func pushEnv(t *testing.T) (*notifsEnv, webpushFix) {
	t.Helper()
	e := newNotifsEnv(t, "demo")
	e.store.nextDestID = 100
	e.n.createdID = 900
	return e, webpushFixture(t)
}

func (e *notifsEnv) register(body string) *httptest.ResponseRecorder {
	e.t.Helper()
	return e.do(req{method: "POST", path: "/api/notify/webpush", json: true, body: body})
}

func (e *notifsEnv) wantRegister(body string, status int, code string) string {
	e.t.Helper()
	rec := e.register(body)
	if rec.Code != status {
		e.t.Fatalf("register = %d %s, want %d", rec.Code, rec.Body.String(), status)
	}
	if code != "" {
		wantError(e.t, rec.Code, rec.Body.String(), code, rec)
	}
	return rec.Body.String()
}

func (e *notifsEnv) destByID(id int64) (destRow, bool) {
	for _, d := range e.store.dests {
		if d.id == id {
			return d, true
		}
	}
	return destRow{}, false
}

func (e *notifsEnv) wantHubCalls(creates int, deleted ...int64) {
	e.t.Helper()
	if got := e.n.createCount(); got != creates || !slices.Equal(e.n.deletedIDs(), deleted) {
		e.t.Fatalf("hub creates=%d deleted=%v, want creates=%d deleted=%v", got, e.n.deletedIDs(), creates, deleted)
	}
}

// wantNoPushSecrets fails when the log holds the endpoint, either key or the endpoint's host.
func wantNoPushSecrets(t *testing.T, logs string, fx webpushFix, endpoint string) {
	t.Helper()
	for _, secret := range []string{endpoint, fx.GoodP256DH, fx.GoodAuth, "fcm.googleapis.com", "secret-body"} {
		if strings.Contains(logs, secret) {
			t.Fatalf("the log holds %q:\n%s", secret, logs)
		}
	}
}

func webpushRow(id int64, fp, label string, notifsID int64, stale bool) destRow {
	return destRow{id: id, notifsID: notifsID, email: testEmail, kind: "webpush", label: label, hint: fp[:4], fingerprint: fp, stale: stale}
}

func discordRow(id int64) destRow {
	return destRow{id: id, notifsID: 5000 + id, email: testEmail, kind: "discord", label: "d", hint: "abc"}
}

// ---- key relay ----------------------------------------------------------------------------------------------------------

func TestWebPushKeyRelay(t *testing.T) {
	fx := webpushFixture(t)
	if fx.KeyEnabledPublicKey == "" {
		t.Fatal("fixture has no key_enabled_public_key")
	}
	relay := func(e *harness) *httptest.ResponseRecorder {
		return e.do(req{method: "GET", path: "/api/notify/webpush-key"})
	}
	wantBody := func(t *testing.T, rec *httptest.ResponseRecorder, want string) {
		t.Helper()
		if rec.Code != 200 {
			t.Fatalf("status %d %s, want 200", rec.Code, rec.Body.String())
		}
		if got := strings.TrimSpace(rec.Body.String()); got != want {
			t.Fatalf("body %q, want %q", got, want)
		}
	}
	t.Run("enabled", func(t *testing.T) {
		e := newNotifsEnv(t, "demo")
		e.n.webpushKey = platform.WebPushKey{State: platform.WebPushKeyEnabled, PublicKey: fx.KeyEnabledPublicKey}
		wantBody(t, relay(e.harness), fmt.Sprintf(`{"public_key":%q,"state":"enabled"}`, fx.KeyEnabledPublicKey)) // encoding/json sorts map keys
		if strings.Contains(e.logs.String(), fx.KeyEnabledPublicKey) {
			t.Fatal("the key reached the logs")
		}
	})
	t.Run("disabled", func(t *testing.T) {
		e := newNotifsEnv(t, "demo")
		e.n.webpushKey = platform.WebPushKey{State: platform.WebPushKeyDisabled}
		wantBody(t, relay(e.harness), `{"state":"disabled"}`)
	})
	t.Run("nil notifier is disabled", func(t *testing.T) {
		hn := newHarnessWith(t, notifsOn)
		wantBody(t, relay(hn), `{"state":"disabled"}`)
	})
	t.Run("zero state with no error is unavailable", func(t *testing.T) {
		e := newNotifsEnv(t, "demo")
		wantBody(t, relay(e.harness), `{"state":"unavailable"}`)
	})
	t.Run("unrecognised state is unavailable", func(t *testing.T) {
		e := newNotifsEnv(t, "demo")
		e.n.webpushKey = platform.WebPushKey{State: platform.WebPushKeyState(99), PublicKey: fx.KeyEnabledPublicKey}
		wantBody(t, relay(e.harness), `{"state":"unavailable"}`)
	})
	t.Run("401 without an identity", func(t *testing.T) {
		e := newNotifsEnv(t, "demo")
		if rec := e.do(req{method: "GET", path: "/api/notify/webpush-key", noAuth: true}); rec.Code != 401 || e.n.webpushKeyCalls != 0 {
			t.Fatalf("status %d, hub asked %d times", rec.Code, e.n.webpushKeyCalls)
		}
	})
	unavailable := []struct {
		name string
		err  error
		log  string
	}{
		{"503", &platform.NotifsError{Status: 503, Message: "secret-body-503"}, "status=503"},
		{"401", &platform.NotifsError{Status: 401, Message: "secret-body-401"}, "status=401"},
		{"403", &platform.NotifsError{Status: 403, Message: "secret-body-403"}, "status=403"},
		{"409", &platform.NotifsError{Status: 409, Message: "secret-body-409"}, "status=409"},
		{"retryable", fmt.Errorf("secret-body-retry: %w", platform.ErrNotifsRetryable), "class=retryable"},
		{"unconfigured", fmt.Errorf("secret-body-unconf: %w", platform.ErrNotifsUnconfigured), "class=unconfigured"},
		{"malformed 200", errors.New("secret-body-malformed"), "class=unavailable"},
	}
	for _, tc := range unavailable {
		t.Run("unavailable "+tc.name, func(t *testing.T) {
			e := newNotifsEnv(t, "demo")
			// A stray enabled key next to an error must never be answered or logged.
			e.n.webpushKey = platform.WebPushKey{State: platform.WebPushKeyEnabled, PublicKey: fx.KeyEnabledPublicKey}
			e.n.webpushKeyErr = tc.err
			wantBody(t, relay(e.harness), `{"state":"unavailable"}`)
			logs := e.logs.String()
			if !strings.Contains(logs, "step=webpush_key") || !strings.Contains(logs, tc.log) {
				t.Fatalf("log lacks step=webpush_key and %s:\n%s", tc.log, logs)
			}
			if e.n.webpushKeyCalls != 1 {
				t.Fatalf("hub asked %d times, want 1", e.n.webpushKeyCalls)
			}
			if strings.Contains(logs, "secret-body") || strings.Contains(logs, fx.KeyEnabledPublicKey) {
				t.Fatalf("the error text reached the logs:\n%s", logs)
			}
		})
	}
}

// ---- register: validation and hub failures ------------------------------------------------------------------------------

func TestRegisterWebPushValidation(t *testing.T) {
	fx := webpushFixture(t)
	good := fx.Endpoints[0].Endpoint
	sub := func(endpoint, p, a string) string {
		return fmt.Sprintf(`{"subscription":{"endpoint":%q,"keys":{"p256dh":%q,"auth":%q}},"device":"iPhone"}`, endpoint, p, a)
	}
	type tcase struct {
		name, body, code string
		status           int
	}
	cases := []tcase{
		{"bad json", `{`, "invalid_subscription", 400},
		{"type mismatch", `{"subscription":5,"device":"x"}`, "invalid_subscription", 400},
		{"replaces type mismatch", `{"replaces":"x"}`, "invalid_subscription", 400},
		{"missing subscription", `{"device":"iPhone"}`, "invalid_subscription", 400},
		{"empty endpoint", sub("", fx.GoodP256DH, fx.GoodAuth), "invalid_subscription", 400},
		{"empty p256dh", sub(good, "", fx.GoodAuth), "invalid_subscription", 400},
		{"empty auth", sub(good, fx.GoodP256DH, ""), "invalid_subscription", 400},
		{"empty device", strings.Replace(sub(good, fx.GoodP256DH, fx.GoodAuth), `"iPhone"`, `""`, 1), "invalid_label", 400},
		{"long device", strings.Replace(sub(good, fx.GoodP256DH, fx.GoodAuth), `"iPhone"`, `"`+strings.Repeat("x", 33)+`"`, 1), "invalid_label", 400},
		{"bad keys", sub(good, "AAAA", fx.GoodAuth), "invalid_endpoint", 400},
		{"bad label and bad endpoint", strings.Replace(sub(good, "AAAA", fx.GoodAuth), `"iPhone"`, `""`, 1), "invalid_label", 400},
		{"bad endpoint and missing replaces", strings.Replace(sub(good, "AAAA", fx.GoodAuth), `"device"`, `"replaces":999,"device"`, 1), "invalid_endpoint", 400},
	}
	for _, e := range fx.Endpoints {
		if !e.Accepted {
			cases = append(cases, tcase{"rejected " + e.Endpoint, sub(e.Endpoint, fx.GoodP256DH, fx.GoodAuth), "invalid_endpoint", 400})
		}
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e, _ := pushEnv(t)
			e.wantRegister(tc.body, tc.status, tc.code)
			e.wantHubCalls(0)
			if len(e.store.dests) != 0 {
				t.Fatalf("a row was stored: %+v", e.store.dests)
			}
		})
	}
	t.Run("no notifier", func(t *testing.T) {
		hn := newHarnessWith(t, notifsOn)
		rec := hn.do(req{method: "POST", path: "/api/notify/webpush", json: true, body: registerBody(fx, good, "iPhone", 0)})
		if rec.Code != 409 {
			t.Fatalf("status %d %s", rec.Code, rec.Body.String())
		}
		wantError(t, rec.Code, rec.Body.String(), "webpush_disabled", rec)
	})
}

func TestRegisterWebPushNewRow(t *testing.T) {
	e, fx := pushEnv(t)
	ep := fx.Fingerprint.Endpoint
	body := e.wantRegister(registerBody(fx, ep, " iPhone ", 0), 201, "")
	var r pushResp
	decode(t, body, &r)
	d := r.Destination
	if d.Kind != "webpush" || d.Label != "iPhone" || d.Fingerprint != fx.Fingerprint.Want || d.Hint != fx.Fingerprint.Want[:4] ||
		d.Expired == nil || *d.Expired || d.Stale {
		t.Fatalf("destination %+v", d)
	}
	if r.Phone == nil || r.Phone.Destinations != 1 {
		t.Fatalf("phone %+v in %s", r.Phone, body)
	}
	row, ok := e.destByID(d.ID)
	if !ok || row.fingerprint != fx.Fingerprint.Want || row.hint != fx.Fingerprint.Want[:4] || row.notifsID != 901 || row.kind != "webpush" || row.email != testEmail {
		t.Fatalf("stored row %+v", row)
	}
	if len(e.n.createIn) != 1 || e.n.createIn[0].Type != "webpush" || e.n.createIn[0].Secrets["endpoint"] != ep {
		t.Fatalf("hub input %+v", e.n.createIn)
	}
	for _, secret := range []string{ep, fx.GoodP256DH, fx.GoodAuth} {
		if strings.Contains(body, secret) || strings.Contains(row.label+row.hint+row.fingerprint, secret) {
			t.Fatalf("the response or the stored row holds %q", secret)
		}
	}
	wantNoPushSecrets(t, e.logs.String(), fx, ep)
}

func TestRegisterWebPushOverAStaleRowAnswersNotExpired(t *testing.T) {
	e, fx := pushEnv(t)
	ep := fx.Endpoints[0].Endpoint
	e.store.dests = append(e.store.dests, webpushRow(7, fpOf(ep), "old", 5001, true))
	var r pushResp
	decode(t, e.wantRegister(registerBody(fx, ep, "iPhone", 0), 200, ""), &r)
	if r.Destination.ID != 7 || r.Destination.Stale || r.Destination.Expired == nil || *r.Destination.Expired {
		t.Fatalf("destination %+v", r.Destination)
	}
	if r.Phone == nil || r.Phone.Destinations != 1 {
		t.Fatalf("phone %+v", r.Phone)
	}
	if row, _ := e.destByID(7); row.stale || row.notifsID != 901 {
		t.Fatalf("row %+v", row)
	}
}

// A service-worker style POST (same-origin Origin plus Sec-Fetch-Site) passes the state-changing guard on the real route,
// and the same body with a foreign Origin is refused before any hub call.
func TestRegisterWebPushSameOriginGuard(t *testing.T) {
	e, fx := pushEnv(t)
	body := registerBody(fx, fx.Fingerprint.Endpoint, "iPhone", 0)
	send := func(origin, site string) *httptest.ResponseRecorder {
		h := map[string]string{"Origin": origin}
		if site != "" {
			h["Sec-Fetch-Site"] = site
		}
		return e.do(req{method: "POST", path: "/api/notify/webpush", body: body, json: true, header: h})
	}
	// A foreign Origin alone (no Sec-Fetch-Site) is refused by the Origin test, not the fetch header.
	if rec := send("https://evil.example", ""); rec.Code != 403 {
		t.Fatalf("cross-site = %d %s", rec.Code, rec.Body.String())
	} else {
		wantError(t, rec.Code, rec.Body.String(), "cross_site", rec)
	}
	if e.n.createCount() != 0 || len(e.store.dests) != 0 {
		t.Fatalf("the refused request reached the hub (%d creates) or stored %+v", e.n.createCount(), e.store.dests)
	}
	if rec := send("https://"+testHost, "same-origin"); rec.Code != 201 {
		t.Fatalf("same-origin = %d %s", rec.Code, rec.Body.String())
	}
}

func TestRegisterWebPushHubFailures(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		status int
		code   string
	}{
		{"422", &platform.NotifsError{Status: 422, Message: "x"}, 409, "webpush_disabled"},
		{"old hub 400", &platform.NotifsError{Status: 400, Message: platform.MsgOldHubWebPushType}, 409, "webpush_disabled"},
		{"other 400", &platform.NotifsError{Status: 400, Message: "invalid secrets.endpoint"}, 400, "invalid_endpoint"},
		{"limit 409", &platform.NotifsError{Status: 409, Message: platform.MsgPersonalLimit}, 409, "webpush_limit"},
		{"404", &platform.NotifsError{Status: 404, Message: "x"}, 424, "webpush_unavailable"},
		{"503", &platform.NotifsError{Status: 503, Message: "x"}, 424, "webpush_unavailable"},
		{"retryable", fmt.Errorf("net: %w", platform.ErrNotifsRetryable), 424, "webpush_unavailable"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e, fx := pushEnv(t)
			e.n.createErr = tc.err
			e.wantRegister(registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 0), tc.status, tc.code)
			e.wantHubCalls(1)
			if len(e.store.dests) != 0 {
				t.Fatalf("a local row exists: %+v", e.store.dests)
			}
		})
	}
}

func TestRegisterWebPushCreateFailureLogNeverHoldsTheEndpointOrKeys(t *testing.T) {
	e, fx := pushEnv(t)
	ep := fx.Endpoints[0].Endpoint
	e.n.createErr = &platform.NotifsError{Status: 400, Message: "secret-body invalid endpoint " + ep + " p256dh " + fx.GoodP256DH + " auth " + fx.GoodAuth}
	e.wantRegister(registerBody(fx, ep, "iPhone", 0), 400, "invalid_endpoint")
	logs := e.logs.String()
	if !strings.Contains(logs, "step=\"create webpush destination\"") || !strings.Contains(logs, "status=400") || !strings.Contains(logs, "class=") {
		t.Fatalf("log lacks the step, status and class:\n%s", logs)
	}
	wantNoPushSecrets(t, logs, fx, ep)
}

func TestRegisterWebPushCap(t *testing.T) {
	seed := func(e *notifsEnv, push ...destRow) {
		for i := int64(1); i <= 10-int64(len(push)); i++ {
			e.store.dests = append(e.store.dests, discordRow(i))
		}
		e.store.dests = append(e.store.dests, push...)
	}
	t.Run("new fingerprint without replaces is refused before the hub", func(t *testing.T) {
		e, fx := pushEnv(t)
		seed(e)
		e.wantRegister(registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 0), 409, "too_many_destinations")
		e.wantHubCalls(0)
	})
	t.Run("replaces proceeds at 10", func(t *testing.T) {
		e, fx := pushEnv(t)
		seed(e, webpushRow(50, strings.Repeat("e", 32), "old", 5050, true))
		e.wantRegister(registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 50), 200, "")
		e.wantHubCalls(1, 5050)
	})
	t.Run("fingerprint match proceeds at 10", func(t *testing.T) {
		e, fx := pushEnv(t)
		ep := fx.Endpoints[0].Endpoint
		seed(e, webpushRow(50, fpOf(ep), "old", 5050, false))
		e.wantRegister(registerBody(fx, ep, "iPhone", 0), 200, "")
		e.wantHubCalls(1, 5050)
		if len(e.store.dests) != 10 {
			t.Fatalf("%d rows", len(e.store.dests))
		}
	})
	t.Run("missing replaces at full answers not_found", func(t *testing.T) {
		e, fx := pushEnv(t)
		seed(e)
		e.wantRegister(registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 999), 404, "not_found")
		e.wantHubCalls(0)
	})
	t.Run("full under the lock", func(t *testing.T) {
		e, fx := pushEnv(t)
		for i := int64(1); i <= 9; i++ {
			e.store.dests = append(e.store.dests, discordRow(i))
		}
		hook := &emailLockHook{fn: func(s *fakeStore) { s.dests = append(s.dests, discordRow(10)) }}
		e.store.onLockEmail = hook
		e.wantRegister(registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 0), 409, "too_many_destinations")
		if !hook.fired.Load() {
			t.Fatal("the lock hook did not fire")
		}
		e.wantHubCalls(1, 901)
		if len(e.store.dests) != 10 {
			t.Fatalf("%d rows, want 10: the 9 seeded plus the one the hook inserted, nothing from the register", len(e.store.dests))
		}
	})
}

func TestRegisterWebPushReplacesChecks(t *testing.T) {
	cases := []struct {
		name     string
		replaces int64
		status   int
		code     string
	}{
		{"another person's row", 20, 404, "not_found"},
		{"missing id", 999, 404, "not_found"},
		{"zero", -1, 404, "not_found"},
		{"negative", -2, 404, "not_found"},
		{"discord row", 1, 409, "not_webpush"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e, fx := pushEnv(t)
			e.store.dests = append(e.store.dests, discordRow(1),
				destRow{id: 20, notifsID: 5020, email: bobEmail, kind: "webpush", label: "b", hint: "bbbb", fingerprint: strings.Repeat("b", 32)})
			body := registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", tc.replaces)
			if tc.replaces == -1 {
				body = strings.Replace(registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 7), `"replaces":7`, `"replaces":0`, 1)
			}
			if tc.replaces == -2 {
				body = strings.Replace(registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 7), `"replaces":7`, `"replaces":-1`, 1)
			}
			e.wantRegister(body, tc.status, tc.code)
			e.wantHubCalls(0)
		})
	}
}

// ---- register: replace, update in place -------------------------------------------------------------------------------

func TestRegisterWebPushReplaceKeepsIDAndOrder(t *testing.T) {
	e, fx := pushEnv(t)
	e.store.dests = append(e.store.dests, webpushRow(7, strings.Repeat("a", 32), "old", 5001, true))
	calls := &callLog{}
	e.n.calls, e.store.calls = calls, calls
	ep := fx.Endpoints[1].Endpoint
	var r pushResp
	decode(t, e.wantRegister(registerBody(fx, ep, "Pixel", 7), 200, ""), &r)
	if r.Destination.ID != 7 || r.Destination.Stale || r.Destination.Label != "Pixel" || r.Destination.Fingerprint != fpOf(ep) {
		t.Fatalf("destination %+v", r.Destination)
	}
	row, _ := e.destByID(7)
	if row.notifsID != 901 || row.stale || row.fingerprint != fpOf(ep) || row.hint != fpOf(ep)[:4] || len(e.store.dests) != 1 {
		t.Fatalf("row %+v (rows %d)", row, len(e.store.dests))
	}
	if got := calls.get(); !slices.Equal(got, []string{"create", "tx-begin", "tx-end", "delete"}) || !slices.Equal(e.n.deletedIDs(), []int64{5001}) {
		t.Fatalf("calls %v deleted %v: the old destination must go after the create, after commit", got, e.n.deletedIDs())
	}
}

func TestRegisterWebPushSameFingerprintUpdatesInPlace(t *testing.T) {
	e, fx := pushEnv(t)
	ep := fx.Endpoints[0].Endpoint
	var first, second pushResp
	decode(t, e.wantRegister(registerBody(fx, ep, "iPhone", 0), 201, ""), &first)
	decode(t, e.wantRegister(registerBody(fx, ep, "iPhone 2", 0), 200, ""), &second)
	if first.Destination.ID != second.Destination.ID || second.Destination.Label != "iPhone 2" || len(e.store.dests) != 1 {
		t.Fatalf("first %+v second %+v rows %d", first.Destination, second.Destination, len(e.store.dests))
	}
	e.wantHubCalls(2, 901)
	if e.store.dests[0].notifsID != 902 {
		t.Fatalf("notifs id %d, want 902", e.store.dests[0].notifsID)
	}
}

func TestRegisterWebPushFingerprintMatchBeatsReplaces(t *testing.T) {
	e, fx := pushEnv(t)
	ep := fx.Endpoints[0].Endpoint
	e.store.dests = append(e.store.dests,
		webpushRow(1, strings.Repeat("a", 32), "A", 5001, true),
		webpushRow(2, fpOf(ep), "B", 5002, false))
	e.wantRegister(registerBody(fx, ep, "New", 1), 200, "")
	a, _ := e.destByID(1)
	b, _ := e.destByID(2)
	if a.notifsID != 5001 || a.label != "A" || !a.stale {
		t.Fatalf("row A changed: %+v", a)
	}
	if b.notifsID != 901 || b.label != "New" {
		t.Fatalf("row B not updated: %+v", b)
	}
	e.wantHubCalls(1, 5002)
}

func TestRegisterWebPushIsScopedToTheEmail(t *testing.T) {
	e, fx := pushEnv(t)
	ep := fx.Endpoints[0].Endpoint
	e.store.dests = append(e.store.dests,
		destRow{id: 1, notifsID: 5001, email: bobEmail, kind: "webpush", label: "bob", hint: fpOf(ep)[:4], fingerprint: fpOf(ep)})
	e.wantRegister(registerBody(fx, ep, "my phone", 0), 201, "")
	b, _ := e.destByID(1)
	if b.notifsID != 5001 || b.label != "bob" {
		t.Fatalf("bob's row changed: %+v", b)
	}
	n := 0
	for _, d := range e.store.dests {
		if d.email == testEmail {
			n++
		}
	}
	if n != 1 || len(e.store.dests) != 2 {
		t.Fatalf("rows %+v", e.store.dests)
	}
}

// ---- register: failures after the hub create --------------------------------------------------------------------------

func TestRegisterWebPushLocalWriteFailureCleansUp(t *testing.T) {
	e, fx := pushEnv(t)
	e.store.failInsert = errors.New("boom")
	e.wantRegister(registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 0), 500, "internal")
	e.wantHubCalls(1, 901)
	if len(e.store.dests) != 0 {
		t.Fatalf("rows %+v", e.store.dests)
	}
}

func TestRegisterWebPushOldDestinationDeleteFailureIsNotFatal(t *testing.T) {
	e, fx := pushEnv(t)
	ep := fx.Endpoints[0].Endpoint
	e.store.dests = append(e.store.dests, webpushRow(7, strings.Repeat("a", 32), "old", 5001, true))
	e.n.deleteErr = &platform.NotifsError{Status: 503, Message: "echo " + ep + " " + fx.GoodP256DH + " " + fx.GoodAuth}
	e.wantRegister(registerBody(fx, ep, "iPhone", 7), 200, "")
	logs := e.logs.String()
	if !strings.Contains(logs, "notify cleanup failed") || !strings.Contains(logs, "status=503") {
		t.Fatalf("log:\n%s", logs)
	}
	wantNoPushSecrets(t, logs, fx, ep)
	if row, _ := e.destByID(7); row.notifsID != 901 || row.stale {
		t.Fatalf("row %+v", row)
	}
}

func TestRegisterWebPushReplacedRowGoneUnderLock(t *testing.T) {
	for _, deleteFails := range []bool{false, true} {
		t.Run(fmt.Sprintf("delete fails %v", deleteFails), func(t *testing.T) {
			e, fx := pushEnv(t)
			ep := fx.Endpoints[0].Endpoint
			e.store.dests = append(e.store.dests, webpushRow(7, strings.Repeat("a", 32), "old", 5001, true))
			hook := &emailLockHook{fn: func(s *fakeStore) {
				s.dests = slices.DeleteFunc(s.dests, func(d destRow) bool { return d.id == 7 })
			}}
			e.store.onLockEmail = hook
			if deleteFails {
				e.n.deleteErr = &platform.NotifsError{Status: 503, Message: "echo " + ep}
			}
			e.wantRegister(registerBody(fx, ep, "iPhone", 7), 404, "not_found")
			if !hook.fired.Load() {
				t.Fatal("the lock hook did not fire")
			}
			e.wantHubCalls(1, 901)
			if len(e.store.dests) != 0 {
				t.Fatalf("rows %+v", e.store.dests)
			}
			if deleteFails {
				logs := e.logs.String()
				if !strings.Contains(logs, "notify cleanup failed") || !strings.Contains(logs, "status=503") || strings.Contains(logs, "fcm.googleapis.com") {
					t.Fatalf("log:\n%s", logs)
				}
			}
		})
	}
}

func TestRegisterWebPushReplacedRowNotWebPushUnderLock(t *testing.T) {
	e, fx := pushEnv(t)
	e.store.dests = append(e.store.dests, webpushRow(7, strings.Repeat("a", 32), "old", 5001, false))
	e.store.onLockEmail = &emailLockHook{fn: func(s *fakeStore) {
		for i := range s.dests {
			s.dests[i].kind = "discord"
		}
	}}
	e.wantRegister(registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 7), 404, "not_found")
	e.wantHubCalls(1, 901)
}

func TestRegisterWebPushUpdateReturnsNoRow(t *testing.T) {
	t.Run("fingerprint match", func(t *testing.T) {
		e, fx := pushEnv(t)
		ep := fx.Endpoints[0].Endpoint
		e.store.dests = append(e.store.dests, webpushRow(7, fpOf(ep), "old", 5001, false))
		e.store.updateNoRows = &oneShot{}
		e.wantRegister(registerBody(fx, ep, "iPhone", 0), 404, "not_found")
		if !e.store.updateNoRows.fired.Load() {
			t.Fatal("the update knob did not fire")
		}
		e.wantHubCalls(1, 901)
		if row, _ := e.destByID(7); row.notifsID != 5001 || row.label != "old" {
			t.Fatalf("row changed: %+v", row)
		}
	})
	t.Run("replaces row", func(t *testing.T) {
		e, fx := pushEnv(t)
		e.store.dests = append(e.store.dests, webpushRow(7, strings.Repeat("a", 32), "old", 5001, false))
		e.store.updateNoRows = &oneShot{}
		e.wantRegister(registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 7), 404, "not_found")
		if !e.store.updateNoRows.fired.Load() {
			t.Fatal("the update knob did not fire")
		}
		e.wantHubCalls(1, 901)
		if row, _ := e.destByID(7); row.notifsID != 5001 {
			t.Fatalf("row changed: %+v", row)
		}
	})
}

func TestRegisterWebPushUniqueViolationFallback(t *testing.T) {
	t.Run("answers with the winner's row unchanged", func(t *testing.T) {
		e, fx := pushEnv(t)
		ep := fx.Endpoints[0].Endpoint
		e.store.dests = append(e.store.dests, webpushRow(7, fpOf(ep), "winner", 5001, false))
		e.store.fpMiss = &oneShot{}
		var r pushResp
		decode(t, e.wantRegister(registerBody(fx, ep, "iPhone", 0), 200, ""), &r)
		if !e.store.fpMiss.fired.Load() {
			t.Fatal("the fingerprint-miss knob was not consumed, so the 23505 branch did not run")
		}
		if r.Destination.ID != 7 || r.Destination.Label != "winner" || len(e.store.dests) != 1 {
			t.Fatalf("destination %+v rows %+v", r.Destination, e.store.dests)
		}
		if row, _ := e.destByID(7); row.notifsID != 5001 || row.label != "winner" {
			t.Fatalf("the winner's row changed: %+v", row)
		}
		e.wantHubCalls(1, 901) // only the loser's own new destination goes; the winner's stays
	})
	t.Run("re-read finds no row", func(t *testing.T) {
		e, fx := pushEnv(t)
		e.store.insert23505NoRow = &oneShot{}
		e.wantRegister(registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 0), 404, "not_found")
		if !e.store.insert23505NoRow.fired.Load() {
			t.Fatal("the insert knob did not fire")
		}
		e.wantHubCalls(1, 901)
		if len(e.store.dests) != 0 {
			t.Fatalf("rows %+v", e.store.dests)
		}
	})
	t.Run("re-read fails", func(t *testing.T) {
		e, fx := pushEnv(t)
		e.store.insert23505NoRow = &oneShot{}
		e.store.rereadErr = &oneShot{}
		e.wantRegister(registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 0), 500, "internal")
		if !e.store.rereadErr.fired.Load() {
			t.Fatal("the re-read knob did not fire: the error must hit the post-rollback re-read, not the pre-hub lookup")
		}
		e.wantHubCalls(1, 901)
		if len(e.store.dests) != 0 {
			t.Fatalf("rows %+v", e.store.dests)
		}
	})
}

func TestRegisterWebPushConcurrentSameFingerprint(t *testing.T) {
	e, fx := pushEnv(t)
	base := e.store.fpLookups.Load()
	var overlapped sync.Once
	sawOverlap := false
	e.n.beforeCreate = func() {
		for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
			if e.store.fpLookups.Load() >= base+2 {
				overlapped.Do(func() { sawOverlap = true })
				return
			}
		}
	}
	body := registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 0)
	var wg sync.WaitGroup
	codes := make([]int, 2)
	for i := range codes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = e.register(body).Code
		}()
	}
	wg.Wait()
	if !sawOverlap {
		t.Fatal("the second request never arrived while the first was creating: the test did not overlap")
	}
	slices.Sort(codes)
	if codes[0] != 200 || codes[1] != 201 {
		t.Fatalf("codes %v, want one 201 and one 200", codes)
	}
	if len(e.store.dests) != 1 {
		t.Fatalf("rows %+v", e.store.dests)
	}
	if live := e.n.createCount() - len(e.n.deletedIDs()); live != 1 {
		t.Fatalf("live hub destinations %d (created %d, deleted %v), want 1", live, e.n.createCount(), e.n.deletedIDs())
	}
}

func TestRegisterWebPushMaximumBodyFitsTheCap(t *testing.T) {
	e, fx := pushEnv(t)
	prefix := "https://fcm.googleapis.com/fcm/send/"
	ep := prefix + strings.Repeat("a", 2048-len(prefix))
	body := registerBody(fx, ep, strings.Repeat("d", 32), 0)
	if len(ep) != 2048 || len(body) >= 4096 {
		t.Fatalf("endpoint %d body %d bytes", len(ep), len(body))
	}
	e.wantRegister(body, 201, "")
}
