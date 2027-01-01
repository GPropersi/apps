package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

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
}

func fpOf(endpoint string) string { return platform.EndpointFingerprint(endpoint) }

// pushHarness is a harness with alice seeded and the fixture loaded. IDs of seeded rows stay below 100 and the fake's
// next insert id starts at 100.
func pushHarness(t *testing.T) (*harness, int64, webpushFix) {
	t.Helper()
	hn := newHarness(t)
	uid := hn.seedUser(alice)
	hn.store.nextID = 100
	return hn, uid, webpushFixture(t)
}

func (hn *harness) register(email, body string) (int, string) {
	hn.t.Helper()
	rec := hn.as(email, "POST", "/api/notify/webpush", body)
	return rec.Code, rec.Body.String()
}

func (hn *harness) wantRegister(email, body string, status int, code string) string {
	hn.t.Helper()
	rec := hn.as(email, "POST", "/api/notify/webpush", body)
	hn.wantStatus(rec, status, code)
	return rec.Body.String()
}

func (hn *harness) destByID(id int64) (fDest, bool) {
	for _, d := range hn.store.dests {
		if d.ID == id {
			return d, true
		}
	}
	return fDest{}, false
}

func (hn *harness) wantHubCalls(creates int, deleted ...int64) {
	hn.t.Helper()
	if hn.notifs.creates != creates || !slices.Equal(hn.notifs.deleted, deleted) {
		hn.t.Fatalf("hub creates=%d deleted=%v, want creates=%d deleted=%v", hn.notifs.creates, hn.notifs.deleted, creates, deleted)
	}
}

func TestRegisterWebPushValidation(t *testing.T) {
	fx := webpushFixture(t)
	good := fx.Endpoints[0].Endpoint
	sub := func(endpoint, p, a string) string {
		return fmt.Sprintf(`{"subscription":{"endpoint":%q,"keys":{"p256dh":%q,"auth":%q}},"device":"iPhone"}`, endpoint, p, a)
	}
	cases := []struct {
		name, body, code string
		status           int
	}{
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
	}
	for _, e := range fx.Endpoints {
		if !e.Accepted {
			cases = append(cases, struct {
				name, body, code string
				status           int
			}{"rejected " + e.Endpoint, sub(e.Endpoint, fx.GoodP256DH, fx.GoodAuth), "invalid_endpoint", 400})
		}
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			hn, _, _ := pushHarness(t)
			hn.wantRegister(alice, tc.body, tc.status, tc.code)
			hn.wantHubCalls(0)
			if len(hn.store.dests) != 0 {
				t.Fatalf("a row was stored: %+v", hn.store.dests)
			}
		})
	}
	t.Run("no notifier", func(t *testing.T) {
		hn := newHarnessWith(t, func(s *Server) { s.Notifs = nil })
		hn.wantRegister(alice, registerBody(fx, good, "iPhone", 0), 409, "webpush_disabled")
	})
}

func TestWebPushNotRegisterableThroughURLRoute(t *testing.T) {
	hn, _, _ := pushHarness(t)
	hn.wantStatus(hn.as(alice, "POST", "/api/notify/destinations", destBody("webpush", "x", "https://fcm.googleapis.com/fcm/send/x")), 400, "invalid_url")
	hn.wantHubCalls(0)
}

func TestRegisterWebPushNewRow(t *testing.T) {
	hn, _, fx := pushHarness(t)
	ep := fx.Fingerprint.Endpoint
	body := hn.wantRegister(alice, registerBody(fx, ep, " iPhone ", 0), 201, "")
	var r pushResp
	decode(t, body, &r)
	d := r.Destination
	if d.Kind != "webpush" || d.Label != "iPhone" || d.Fingerprint != fx.Fingerprint.Want || d.Hint != fx.Fingerprint.Want[:4] ||
		d.Expired == nil || *d.Expired || d.Stale {
		t.Fatalf("destination %+v", d)
	}
	row, ok := hn.destByID(d.ID)
	if !ok || row.Fingerprint != fx.Fingerprint.Want || row.Hint != fx.Fingerprint.Want[:4] || row.NotifsID != 901 || row.Kind != "webpush" {
		t.Fatalf("stored row %+v", row)
	}
	if len(hn.notifs.created) != 1 || hn.notifs.created[0].Type != "webpush" || hn.notifs.created[0].Secrets["endpoint"] != ep {
		t.Fatalf("hub input %+v", hn.notifs.created)
	}
	if !strings.Contains(body, `"settings"`) {
		t.Fatalf("no settings in %s", body)
	}
}

// A service-worker style POST (same-origin Origin plus Sec-Fetch-Site) passes the state-changing guard on the real route,
// and the same body with a foreign Origin is refused.
func TestRegisterWebPushSameOriginGuard(t *testing.T) {
	hn, _, fx := pushHarness(t)
	body := registerBody(fx, fx.Fingerprint.Endpoint, "iPhone", 0)
	send := func(origin string, site string) *httptest.ResponseRecorder {
		h := map[string]string{"X-Test-Email": alice, "Origin": origin}
		if site != "" {
			h["Sec-Fetch-Site"] = site
		}
		return hn.do(req{method: "POST", path: "/api/notify/webpush", body: body, json: true, header: h})
	}
	hn.wantStatus(send("https://"+testHost, "same-origin"), 201, "")
	// A foreign Origin alone (no Sec-Fetch-Site) is refused by the Origin test, not the fetch header.
	hn.wantStatus(send("https://evil.example", ""), 403, "cross_site")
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
			hn, _, fx := pushHarness(t)
			hn.notifs.createErr = tc.err
			hn.wantRegister(alice, registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 0), tc.status, tc.code)
			hn.wantHubCalls(1)
			if len(hn.store.dests) != 0 {
				t.Fatalf("a local row exists: %+v", hn.store.dests)
			}
		})
	}
}

func TestRegisterWebPushCap(t *testing.T) {
	seed := func(hn *harness, uid int64, push ...fDest) {
		for i := int64(1); i <= 10-int64(len(push)); i++ {
			hn.store.dests = append(hn.store.dests, fDest{ID: i, UserID: uid, NotifsID: 5000 + i, Kind: "discord", Label: "d", Hint: "abc"})
		}
		hn.store.dests = append(hn.store.dests, push...)
	}
	t.Run("new fingerprint without replaces is refused before the hub", func(t *testing.T) {
		hn, uid, fx := pushHarness(t)
		seed(hn, uid)
		hn.wantRegister(alice, registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 0), 409, "too_many_destinations")
		hn.wantHubCalls(0)
	})
	t.Run("replaces proceeds at 10", func(t *testing.T) {
		hn, uid, fx := pushHarness(t)
		seed(hn, uid, fDest{ID: 50, UserID: uid, NotifsID: 5050, Kind: "webpush", Label: "old", Hint: "zzzz", Fingerprint: strings.Repeat("e", 32), Stale: true})
		hn.wantRegister(alice, registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 50), 200, "")
		hn.wantHubCalls(1, 5050)
	})
	t.Run("fingerprint match proceeds at 10", func(t *testing.T) {
		hn, uid, fx := pushHarness(t)
		ep := fx.Endpoints[0].Endpoint
		seed(hn, uid, fDest{ID: 50, UserID: uid, NotifsID: 5050, Kind: "webpush", Label: "old", Hint: fpOf(ep)[:4], Fingerprint: fpOf(ep)})
		hn.wantRegister(alice, registerBody(fx, ep, "iPhone", 0), 200, "")
		hn.wantHubCalls(1, 5050)
		if len(hn.store.dests) != 10 {
			t.Fatalf("%d rows", len(hn.store.dests))
		}
	})
	t.Run("full under the lock", func(t *testing.T) {
		hn, uid, fx := pushHarness(t)
		for i := int64(1); i <= 9; i++ {
			hn.store.dests = append(hn.store.dests, fDest{ID: i, UserID: uid, NotifsID: 5000 + i, Kind: "discord", Label: "d", Hint: "abc"})
		}
		hn.store.onLockUser = &lockHook{fn: func(tx *fakeStore, _ int64) {
			tx.dests = append(tx.dests, fDest{ID: 10, UserID: uid, NotifsID: 5010, Kind: "discord", Label: "d", Hint: "abc"})
		}}
		hn.wantRegister(alice, registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 0), 409, "too_many_destinations")
		if !hn.store.onLockUser.fired {
			t.Fatal("the LockUser hook did not fire")
		}
		hn.wantHubCalls(1, 901)
		if len(hn.store.dests) != 10 {
			t.Fatalf("%d rows, want 10: the 9 seeded plus the one the hook inserted, nothing from the register", len(hn.store.dests))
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
		{"another user's row", 20, 404, "not_found"},
		{"missing id", 999, 404, "not_found"},
		{"zero", -1, 404, "not_found"},
		{"discord row", 1, 409, "not_webpush"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			hn, uid, fx := pushHarness(t)
			bobID := hn.seedUser(bob)
			hn.store.dests = append(hn.store.dests,
				fDest{ID: 1, UserID: uid, NotifsID: 5001, Kind: "discord", Label: "d", Hint: "abc"},
				fDest{ID: 20, UserID: bobID, NotifsID: 5020, Kind: "webpush", Label: "b", Hint: "bbbb", Fingerprint: strings.Repeat("b", 32)})
			bodyStr := registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", tc.replaces)
			if tc.replaces == -1 {
				bodyStr = strings.Replace(registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 7), `"replaces":7`, `"replaces":0`, 1)
			}
			hn.wantRegister(alice, bodyStr, tc.status, tc.code)
			hn.wantHubCalls(0)
		})
	}
}

func TestRegisterWebPushReplaceKeepsIDAndRouting(t *testing.T) {
	hn, uid, fx := pushHarness(t)
	oldFP := strings.Repeat("a", 32)
	hn.store.dests = append(hn.store.dests, fDest{ID: 7, UserID: uid, NotifsID: 5001, Kind: "webpush", Label: "old", Hint: "aaaa", Fingerprint: oldFP, Stale: true})
	hn.store.kindRoutes = append(hn.store.kindRoutes, fKindRoute{UserID: uid, KindID: 1, Ntfy: "own", DestIDs: []int64{7}})
	var calls []string
	hn.notifs.log = &calls
	hn.store.calls = &calls
	ep := fx.Endpoints[1].Endpoint
	body := hn.wantRegister(alice, registerBody(fx, ep, "Pixel", 7), 200, "")
	var r pushResp
	decode(t, body, &r)
	if r.Destination.ID != 7 || r.Destination.Stale || r.Destination.Label != "old" || r.Destination.Fingerprint != fpOf(ep) {
		t.Fatalf("destination %+v", r.Destination)
	}
	row, _ := hn.destByID(7)
	if row.NotifsID != 901 || row.Stale || row.Fingerprint != fpOf(ep) || row.Hint != fpOf(ep)[:4] || len(hn.store.dests) != 1 {
		t.Fatalf("row %+v (rows %d)", row, len(hn.store.dests))
	}
	if got := hn.store.kindRoutes[0].DestIDs; !slices.Equal(got, []int64{7}) {
		t.Fatalf("routing rule now lists %v", got)
	}
	order := slices.DeleteFunc(slices.Clone(calls), func(c string) bool { return c != "create" && c != "delete" && c != "tx-begin" && c != "tx-end" })
	if !slices.Equal(order, []string{"create", "tx-begin", "tx-end", "delete"}) || !slices.Equal(hn.notifs.deleted, []int64{5001}) {
		t.Fatalf("hub calls %v deleted %v: the old destination must go after the create, after commit", calls, hn.notifs.deleted)
	}
}

func TestRegisterWebPushSameFingerprintUpdatesInPlace(t *testing.T) {
	hn, _, fx := pushHarness(t)
	ep := fx.Endpoints[0].Endpoint
	var first, second pushResp
	decode(t, hn.wantRegister(alice, registerBody(fx, ep, "iPhone", 0), 201, ""), &first)
	decode(t, hn.wantRegister(alice, registerBody(fx, ep, "iPhone 2", 0), 200, ""), &second)
	if first.Destination.ID != second.Destination.ID || second.Destination.Label != "iPhone" || len(hn.store.dests) != 1 {
		t.Fatalf("first %+v second %+v rows %d", first.Destination, second.Destination, len(hn.store.dests))
	}
	hn.wantHubCalls(2, 901)
	if hn.store.dests[0].NotifsID != 902 {
		t.Fatalf("notifs id %d, want 902", hn.store.dests[0].NotifsID)
	}
}

func TestRegisterWebPushFingerprintMatchBeatsReplaces(t *testing.T) {
	hn, uid, fx := pushHarness(t)
	ep := fx.Endpoints[0].Endpoint
	hn.store.dests = append(hn.store.dests,
		fDest{ID: 1, UserID: uid, NotifsID: 5001, Kind: "webpush", Label: "A", Hint: "aaaa", Fingerprint: strings.Repeat("a", 32), Stale: true},
		fDest{ID: 2, UserID: uid, NotifsID: 5002, Kind: "webpush", Label: "B", Hint: fpOf(ep)[:4], Fingerprint: fpOf(ep)})
	hn.wantRegister(alice, registerBody(fx, ep, "New", 1), 200, "")
	a, _ := hn.destByID(1)
	b, _ := hn.destByID(2)
	if a.NotifsID != 5001 || a.Label != "A" || !a.Stale {
		t.Fatalf("row A changed: %+v", a)
	}
	if b.NotifsID != 901 || b.Label != "B" { // a re-register never renames
		t.Fatalf("row B not updated: %+v", b)
	}
	hn.wantHubCalls(1, 5002)
}

func TestRegisterWebPushIsScopedToTheViewer(t *testing.T) {
	hn, uid, fx := pushHarness(t)
	bobID := hn.seedUser(bob)
	ep := fx.Endpoints[0].Endpoint
	hn.store.dests = append(hn.store.dests, fDest{ID: 1, UserID: bobID, NotifsID: 5001, Kind: "webpush", Label: "bob", Hint: fpOf(ep)[:4], Fingerprint: fpOf(ep)})
	hn.wantRegister(alice, registerBody(fx, ep, "alice phone", 0), 201, "")
	b, _ := hn.destByID(1)
	if b.NotifsID != 5001 || b.Label != "bob" {
		t.Fatalf("bob's row changed: %+v", b)
	}
	n := 0
	for _, d := range hn.store.dests {
		if d.UserID == uid {
			n++
		}
	}
	if n != 1 || len(hn.store.dests) != 2 {
		t.Fatalf("rows %+v", hn.store.dests)
	}
}

func TestRegisterWebPushLocalWriteFailureCleansUp(t *testing.T) {
	hn, _, fx := pushHarness(t)
	hn.store.failInsertDest = errors.New("boom")
	hn.wantRegister(alice, registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 0), 500, "internal")
	hn.wantHubCalls(1, 901)
	if len(hn.store.dests) != 0 {
		t.Fatalf("rows %+v", hn.store.dests)
	}
}

func TestRegisterWebPushOldDestinationDeleteFailureIsNotFatal(t *testing.T) {
	hn, uid, fx := pushHarness(t)
	hn.store.dests = append(hn.store.dests, fDest{ID: 7, UserID: uid, NotifsID: 5001, Kind: "webpush", Label: "old", Hint: "aaaa", Fingerprint: strings.Repeat("a", 32), Stale: true})
	hn.notifs.deleteErr = &platform.NotifsError{Status: 503, Message: "echo " + fx.Endpoints[0].Endpoint}
	hn.wantRegister(alice, registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 7), 200, "")
	logs := hn.logs.String()
	if !strings.Contains(logs, "notify cleanup failed") || !strings.Contains(logs, "status=503") || strings.Contains(logs, "fcm.googleapis.com") {
		t.Fatalf("log:\n%s", logs)
	}
	if row, _ := hn.destByID(7); row.NotifsID != 901 || row.Stale {
		t.Fatalf("row %+v", row)
	}
}

func TestRegisterWebPushReplacedRowGoneUnderLock(t *testing.T) {
	for _, deleteFails := range []bool{false, true} {
		t.Run(fmt.Sprintf("delete fails %v", deleteFails), func(t *testing.T) {
			hn, uid, fx := pushHarness(t)
			ep := fx.Endpoints[0].Endpoint
			hn.store.dests = append(hn.store.dests, fDest{ID: 7, UserID: uid, NotifsID: 5001, Kind: "webpush", Label: "old", Hint: "aaaa", Fingerprint: strings.Repeat("a", 32), Stale: true})
			hn.store.onLockUser = &lockHook{fn: func(tx *fakeStore, _ int64) {
				tx.dests = slices.DeleteFunc(tx.dests, func(d fDest) bool { return d.ID == 7 })
			}}
			if deleteFails {
				hn.notifs.deleteErr = &platform.NotifsError{Status: 503, Message: "echo " + ep}
			}
			hn.wantRegister(alice, registerBody(fx, ep, "iPhone", 7), 404, "not_found")
			if !hn.store.onLockUser.fired {
				t.Fatal("the LockUser hook did not fire")
			}
			hn.wantHubCalls(1, 901)
			if row, _ := hn.destByID(7); row.NotifsID != 5001 || row.Label != "old" {
				t.Fatalf("row changed: %+v", row)
			}
			if deleteFails {
				logs := hn.logs.String()
				if !strings.Contains(logs, "notify cleanup failed") || !strings.Contains(logs, "status=503") || strings.Contains(logs, "fcm.googleapis.com") {
					t.Fatalf("log:\n%s", logs)
				}
			}
		})
	}
}

func TestRegisterWebPushReplacedRowNotWebPushUnderLock(t *testing.T) {
	hn, uid, fx := pushHarness(t)
	hn.store.dests = append(hn.store.dests, fDest{ID: 7, UserID: uid, NotifsID: 5001, Kind: "webpush", Label: "old", Hint: "aaaa", Fingerprint: strings.Repeat("a", 32)})
	hn.store.onLockUser = &lockHook{fn: func(tx *fakeStore, _ int64) {
		for i := range tx.dests {
			tx.dests[i].Kind = "discord"
		}
	}}
	hn.wantRegister(alice, registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 7), 404, "not_found")
	hn.wantHubCalls(1, 901)
}

func TestRegisterWebPushUpdateReturnsNoRow(t *testing.T) {
	t.Run("fingerprint match", func(t *testing.T) {
		hn, uid, fx := pushHarness(t)
		ep := fx.Endpoints[0].Endpoint
		hn.store.dests = append(hn.store.dests, fDest{ID: 7, UserID: uid, NotifsID: 5001, Kind: "webpush", Label: "old", Hint: fpOf(ep)[:4], Fingerprint: fpOf(ep)})
		hn.store.updateNoRows = &oneShot{}
		hn.wantRegister(alice, registerBody(fx, ep, "iPhone", 0), 404, "not_found")
		if !hn.store.updateNoRows.fired.Load() {
			t.Fatal("the update knob did not fire")
		}
		hn.wantHubCalls(1, 901)
		if row, _ := hn.destByID(7); row.NotifsID != 5001 || row.Label != "old" {
			t.Fatalf("row changed: %+v", row)
		}
	})
	t.Run("replaces row", func(t *testing.T) {
		hn, uid, fx := pushHarness(t)
		hn.store.dests = append(hn.store.dests, fDest{ID: 7, UserID: uid, NotifsID: 5001, Kind: "webpush", Label: "old", Hint: "aaaa", Fingerprint: strings.Repeat("a", 32)})
		hn.store.updateNoRows = &oneShot{}
		hn.wantRegister(alice, registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 7), 404, "not_found")
		if !hn.store.updateNoRows.fired.Load() {
			t.Fatal("the update knob did not fire")
		}
		hn.wantHubCalls(1, 901)
		if row, _ := hn.destByID(7); row.NotifsID != 5001 {
			t.Fatalf("row changed: %+v", row)
		}
	})
}

func TestRegisterWebPushUniqueViolationFallback(t *testing.T) {
	t.Run("answers with the existing row", func(t *testing.T) {
		hn, uid, fx := pushHarness(t)
		ep := fx.Endpoints[0].Endpoint
		hn.store.dests = append(hn.store.dests, fDest{ID: 7, UserID: uid, NotifsID: 5001, Kind: "webpush", Label: "winner", Hint: fpOf(ep)[:4], Fingerprint: fpOf(ep)})
		hn.store.fpMiss = &oneShot{}
		var r pushResp
		decode(t, hn.wantRegister(alice, registerBody(fx, ep, "iPhone", 0), 200, ""), &r)
		if !hn.store.fpMiss.fired.Load() {
			t.Fatal("the fingerprint-miss knob was not consumed, so the 23505 branch did not run")
		}
		if r.Destination.ID != 7 || r.Destination.Label != "winner" || len(hn.store.dests) != 1 {
			t.Fatalf("destination %+v rows %+v", r.Destination, hn.store.dests)
		}
		hn.wantHubCalls(1, 901)
	})
	t.Run("re-read finds no row", func(t *testing.T) {
		hn, _, fx := pushHarness(t)
		hn.store.insert23505NoRow = &oneShot{}
		hn.wantRegister(alice, registerBody(fx, fx.Endpoints[0].Endpoint, "iPhone", 0), 404, "not_found")
		if !hn.store.insert23505NoRow.fired.Load() {
			t.Fatal("the insert knob did not fire")
		}
		hn.wantHubCalls(1, 901)
		if len(hn.store.dests) != 0 {
			t.Fatalf("rows %+v", hn.store.dests)
		}
	})
}

func TestRegisterWebPushConcurrentSameFingerprint(t *testing.T) {
	hn, _, fx := pushHarness(t)
	hn.wantStatus(hn.as(alice, "GET", "/api/me", ""), 200, "")
	base := hn.store.arrived.Load()
	var overlapped atomic.Bool
	hn.notifs.beforeCreate = func() {
		for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
			if hn.store.arrived.Load() >= base+2 {
				overlapped.Store(true)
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
			codes[i], _ = hn.register(alice, body)
		}()
	}
	wg.Wait()
	if !overlapped.Load() {
		t.Fatal("the second request never arrived while the first was creating: the test did not overlap")
	}
	slices.Sort(codes)
	if codes[0] != 200 || codes[1] != 201 {
		t.Fatalf("codes %v, want one 201 and one 200", codes)
	}
	if len(hn.store.dests) != 1 {
		t.Fatalf("rows %+v", hn.store.dests)
	}
	if live := hn.notifs.creates - hn.notifs.deletes; live != 1 {
		t.Fatalf("live hub destinations %d (created %d, deleted %d), want 1", live, hn.notifs.creates, hn.notifs.deletes)
	}
}

func TestRegisterWebPushMaximumBodyFitsTheCap(t *testing.T) {
	hn, _, fx := pushHarness(t)
	prefix := "https://fcm.googleapis.com/fcm/send/"
	ep := prefix + strings.Repeat("a", 2048-len(prefix))
	body := registerBody(fx, ep, strings.Repeat("d", 32), 0)
	if len(ep) != 2048 || len(body) >= 4096 {
		t.Fatalf("endpoint %d body %d bytes", len(ep), len(body))
	}
	hn.wantRegister(alice, body, 201, "")
}
