package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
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

// webpushFixture loads the shared fixture from the platform package (Steps 3-4 reuse it).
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

func TestWebPushKeyRelay(t *testing.T) {
	fx := webpushFixture(t)
	if fx.KeyEnabledPublicKey == "" {
		t.Fatal("fixture has no key_enabled_public_key")
	}
	t.Run("enabled", func(t *testing.T) {
		hn := newHarness(t)
		hn.notifs.webpushKey = platform.WebPushKey{State: platform.WebPushKeyEnabled, PublicKey: fx.KeyEnabledPublicKey}
		rec := hn.as(alice, "GET", "/api/notify/webpush-key", "")
		hn.wantStatus(rec, 200, "")
		want := fmt.Sprintf(`{"public_key":%q,"state":"enabled"}`, fx.KeyEnabledPublicKey) // encoding/json sorts map keys
		if got := strings.TrimSpace(rec.Body.String()); got != want {
			t.Fatalf("body %q, want %q", got, want)
		}
		if strings.Contains(hn.logs.String(), fx.KeyEnabledPublicKey) {
			t.Fatal("the key reached the logs")
		}
	})
	t.Run("disabled", func(t *testing.T) {
		hn := newHarness(t)
		hn.notifs.webpushKey = platform.WebPushKey{State: platform.WebPushKeyDisabled}
		rec := hn.as(alice, "GET", "/api/notify/webpush-key", "")
		hn.wantStatus(rec, 200, "")
		if got := strings.TrimSpace(rec.Body.String()); got != `{"state":"disabled"}` {
			t.Fatalf("body %q", got)
		}
	})
	t.Run("nil notifier is disabled", func(t *testing.T) {
		hn := newHarnessWith(t, func(s *Server) { s.Notifs = nil })
		rec := hn.as(alice, "GET", "/api/notify/webpush-key", "")
		hn.wantStatus(rec, 200, "")
		if got := strings.TrimSpace(rec.Body.String()); got != `{"state":"disabled"}` {
			t.Fatalf("body %q", got)
		}
	})
	t.Run("zero state with no error is unavailable", func(t *testing.T) {
		hn := newHarness(t)
		rec := hn.as(alice, "GET", "/api/notify/webpush-key", "")
		hn.wantStatus(rec, 200, "")
		if got := strings.TrimSpace(rec.Body.String()); got != `{"state":"unavailable"}` {
			t.Fatalf("body %q", got)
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
			hn := newHarness(t)
			hn.notifs.webpushKey = platform.WebPushKey{State: platform.WebPushKeyUnavailable}
			hn.notifs.webpushKeyErr = tc.err
			hn.notifs.webpushKey.PublicKey = fx.KeyEnabledPublicKey // a stray key must never be logged either
			rec := hn.as(alice, "GET", "/api/notify/webpush-key", "")
			hn.wantStatus(rec, 200, "")
			if got := strings.TrimSpace(rec.Body.String()); got != `{"state":"unavailable"}` {
				t.Fatalf("body %q", got)
			}
			logs := hn.logs.String()
			if !strings.Contains(logs, "step=webpush_key") || !strings.Contains(logs, tc.log) {
				t.Fatalf("log lacks step=webpush_key and %s:\n%s", tc.log, logs)
			}
			if hn.notifs.webpushKeyCalls != 1 {
				t.Fatalf("hub asked %d times, want 1", hn.notifs.webpushKeyCalls)
			}
			if strings.Contains(logs, "secret-body") || strings.Contains(logs, fx.KeyEnabledPublicKey) {
				t.Fatalf("the error text reached the logs:\n%s", logs)
			}
		})
	}
}

func TestListDestinationsWebPushFields(t *testing.T) {
	hn := newHarness(t)
	uid := hn.seedUser(alice)
	hn.store.dests = append(hn.store.dests,
		fDest{ID: 1, UserID: uid, NotifsID: 5001, Kind: "discord", Label: "Family", Hint: "abc"},
		fDest{ID: 2, UserID: uid, NotifsID: 5002, Kind: "webpush", Label: "iPhone", Hint: "ab12", Fingerprint: "ab12" + strings.Repeat("0", 28)},
		fDest{ID: 3, UserID: uid, NotifsID: 5003, Kind: "webpush", Label: "Laptop", Hint: "cd34", Fingerprint: "cd34" + strings.Repeat("1", 28), Stale: true},
		fDest{ID: 4, UserID: uid, NotifsID: 5004, Kind: "webhook", Label: "Old", Hint: "xyz", Stale: true},
	)
	rec := hn.as(alice, "GET", "/api/notify/destinations", "")
	hn.wantStatus(rec, 200, "")
	var raw struct {
		Destinations []json.RawMessage `json:"destinations"`
	}
	decode(t, rec.Body.String(), &raw)
	if len(raw.Destinations) != 4 {
		t.Fatalf("got %d rows", len(raw.Destinations))
	}
	if got, want := string(raw.Destinations[3]), `{"id":4,"kind":"webhook","label":"Old","hint":"xyz","stale":true}`; got != want {
		t.Fatalf("stale webhook row %s, want %s", got, want)
	}
	if got, want := string(raw.Destinations[0]), `{"id":1,"kind":"discord","label":"Family","hint":"abc","stale":false}`; got != want {
		t.Fatalf("discord row %s, want %s", got, want)
	}
	wantPush := `{"id":2,"kind":"webpush","label":"iPhone","hint":"ab12","stale":false,"fingerprint":"ab12` + strings.Repeat("0", 28) + `","expired":false}`
	if got := string(raw.Destinations[1]); got != wantPush {
		t.Fatalf("webpush row %s, want %s", got, wantPush)
	}
	var fresh, expired struct {
		Fingerprint string `json:"fingerprint"`
		Expired     *bool  `json:"expired"`
		Stale       bool   `json:"stale"`
	}
	decode(t, string(raw.Destinations[1]), &fresh)
	decode(t, string(raw.Destinations[2]), &expired)
	if fresh.Fingerprint != "ab12"+strings.Repeat("0", 28) || fresh.Expired == nil || *fresh.Expired || fresh.Stale {
		t.Fatalf("fresh webpush row %s", raw.Destinations[1])
	}
	if !strings.Contains(string(raw.Destinations[1]), `"expired":false`) {
		t.Fatalf("expired:false must be present: %s", raw.Destinations[1])
	}
	if expired.Expired == nil || !*expired.Expired || !expired.Stale {
		t.Fatalf("stale webpush row %s", raw.Destinations[2])
	}
	for _, banned := range []string{"endpoint", "p256dh", "auth", "keys"} {
		if strings.Contains(rec.Body.String(), banned) {
			t.Fatalf("list body mentions %q: %s", banned, rec.Body.String())
		}
	}
}
