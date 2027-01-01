package app

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// namedPushResp is a push destination answer with the device naming fields.
type namedPushResp struct {
	Destination struct {
		ID         int64  `json:"id"`
		Kind       string `json:"kind"`
		Label      string `json:"label"`
		DeviceType string `json:"device_type"`
		Standalone *bool  `json:"standalone"`
		CreatedAt  string `json:"created_at"`
		LastSentAt string `json:"last_sent_at"`
	} `json:"destination"`
}

func registerWith(fx webpushFix, endpoint, device string, extra string) string {
	return strings.TrimSuffix(registerBody(fx, endpoint, device, 0), "}") + extra + "}"
}

func renamePath(id int64) string { return fmt.Sprintf("/api/notify/destinations/%d", id) }

func TestRegisterWebPushNewDeviceGetsSystemNameAndType(t *testing.T) {
	cases := []struct{ device, label, deviceType string }{
		{"Safari on iPhone", "iPhone", "Safari on iPhone"},
		{"Chrome on Windows", "Windows", "Chrome on Windows"},
		{"Safari on device", "Safari on device", "Safari on device"},
		{"My phone", "My phone", "My phone"},
	}
	for _, c := range cases {
		t.Run(c.device, func(t *testing.T) {
			hn, _, fx := pushHarness(t)
			var r namedPushResp
			decode(t, hn.wantRegister(alice, registerBody(fx, fx.Fingerprint.Endpoint, c.device, 0), 201, ""), &r)
			d := r.Destination
			if d.Label != c.label || d.DeviceType != c.deviceType || d.CreatedAt == "" || d.LastSentAt != "" || d.Standalone != nil {
				t.Fatalf("destination %+v, want label %q type %q, a created_at, no last_sent_at, no standalone", d, c.label, c.deviceType)
			}
			if len(hn.notifs.created) != 1 || hn.notifs.created[0].Label != c.device {
				t.Fatalf("hub label = %+v, want the automatic text %q", hn.notifs.created, c.device)
			}
		})
	}
}

func TestRegisterWebPushKeepsNameTypeAndDatesAndStandalone(t *testing.T) {
	hn, _, fx := pushHarness(t)
	ep := fx.Fingerprint.Endpoint
	var r namedPushResp
	decode(t, hn.wantRegister(alice, registerWith(fx, ep, "Safari on iPhone", `,"standalone":true`), 201, ""), &r)
	id := r.Destination.ID
	if r.Destination.Standalone == nil || !*r.Destination.Standalone {
		t.Fatalf("standalone not stored: %+v", r.Destination)
	}
	hn.wantStatus(hn.as(alice, "PATCH", renamePath(id), `{"label":"Mum's phone"}`), 200, "")
	hn.store.dests[0].LastSentAt = pgtype.Timestamptz{Time: fakeSentAt, Valid: true}

	reregister := func(body string) namedPushResp {
		var out namedPushResp
		decode(t, hn.wantRegister(alice, body, 200, ""), &out)
		return out
	}
	// Same fingerprint, the service worker's text as `device`, no standalone: everything stays.
	out := reregister(registerBody(fx, ep, "Mum's phone", 0))
	d := out.Destination
	if d.ID != id || d.Label != "Mum's phone" || d.DeviceType != "Safari on iPhone" || d.CreatedAt == "" || d.LastSentAt == "" ||
		d.Standalone == nil || !*d.Standalone {
		t.Fatalf("after a silent re-register: %+v", d)
	}
	// With standalone, the value is replaced.
	out = reregister(registerWith(fx, ep, "Safari on iPhone", `,"standalone":false`))
	if s := out.Destination.Standalone; s == nil || *s || out.Destination.Label != "Mum's phone" {
		t.Fatalf("after standalone=false: %+v", out.Destination)
	}
	// A new endpoint through `replaces` keeps the name, type and dates as well.
	other := fx.Endpoints[0].Endpoint
	if other == ep {
		other = fx.Endpoints[1].Endpoint
	}
	out2 := hn.wantRegister(alice, registerBody(fx, other, "Chrome on Windows", id), 200, "")
	var rr namedPushResp
	decode(t, out2, &rr)
	if rr.Destination.ID != id || rr.Destination.Label != "Mum's phone" || rr.Destination.DeviceType != "Safari on iPhone" ||
		rr.Destination.LastSentAt == "" {
		t.Fatalf("after replaces: %+v", rr.Destination)
	}
}

func TestRenameDestination(t *testing.T) {
	hn, _, fx := pushHarness(t)
	hn.seedUser(bob)
	var r namedPushResp
	decode(t, hn.wantRegister(alice, registerWith(fx, fx.Fingerprint.Endpoint, "Safari on iPhone", `,"standalone":true`), 201, ""), &r)
	id := r.Destination.ID
	hn.store.dests[0].LastSentAt = pgtype.Timestamptz{Time: fakeSentAt, Valid: true}

	t.Run("owner", func(t *testing.T) {
		var out namedPushResp
		rec := hn.as(alice, "PATCH", renamePath(id), `{"label":"  Kitchen  "}`)
		hn.wantStatus(rec, 200, "")
		decode(t, rec.Body.String(), &out)
		d := out.Destination
		if d.Label != "Kitchen" || d.DeviceType != "Safari on iPhone" || d.CreatedAt != r.Destination.CreatedAt || d.LastSentAt == "" ||
			d.Standalone == nil || !*d.Standalone || d.ID != id {
			t.Fatalf("renamed: %+v", d)
		}
		if hn.notifs.creates != 1 {
			t.Fatalf("a rename called the hub: creates=%d", hn.notifs.creates)
		}
	})
	t.Run("another user", func(t *testing.T) {
		hn.wantStatus(hn.as(bob, "PATCH", renamePath(id), `{"label":"Mine now"}`), 404, "not_found")
		if hn.store.dests[0].Label != "Kitchen" {
			t.Fatalf("label = %q", hn.store.dests[0].Label)
		}
	})
	t.Run("unknown and malformed ids", func(t *testing.T) {
		hn.wantStatus(hn.as(alice, "PATCH", renamePath(9999), `{"label":"x"}`), 404, "not_found")
		hn.wantStatus(hn.as(alice, "PATCH", "/api/notify/destinations/abc", `{"label":"x"}`), 404, "not_found")
	})
	t.Run("invalid labels", func(t *testing.T) {
		for _, body := range map[string]string{
			"blank":       `{"label":"   "}`,
			"empty":       `{"label":""}`,
			"missing":     `{}`,
			"too long":    `{"label":"` + strings.Repeat("x", 33) + `"}`,
			"unprintable": `{"label":"a\u0007b"}`,
			"wrong type":  `{"label":5}`,
			"malformed":   `{`,
		} {
			hn.wantStatus(hn.as(alice, "PATCH", renamePath(id), body), 400, "invalid_label")
		}
		if hn.store.dests[0].Label != "Kitchen" {
			t.Fatalf("label = %q", hn.store.dests[0].Label)
		}
	})
	t.Run("a 32 character name is fine", func(t *testing.T) {
		hn.wantStatus(hn.as(alice, "PATCH", renamePath(id), `{"label":"`+strings.Repeat("y", 32)+`"}`), 200, "")
	})
	t.Run("discord and webhook rows", func(t *testing.T) {
		for _, kind := range []string{"discord", "webhook"} {
			url := discordURL
			if kind == "webhook" {
				url = webhookURL
			}
			d := hn.addDest(alice, kind, url).Destination
			hn.wantStatus(hn.as(alice, "PATCH", renamePath(d.ID), `{"label":"Renamed"}`), 409, "not_webpush")
			for _, row := range hn.store.dests {
				if row.ID == d.ID && row.Label == "Renamed" {
					t.Fatalf("a %s row was renamed", kind)
				}
			}
		}
	})
	t.Run("row removed between the read and the rename is a 404", func(t *testing.T) {
		saved := slices.Clone(hn.store.dests)
		hn.store.afterGetDest = &lockHook{fn: func(s *fakeStore, id int64) {
			s.dests = slices.DeleteFunc(s.dests, func(d fDest) bool { return d.ID == id })
		}}
		defer func() {
			hn.store.afterGetDest = nil
			hn.store.dests = saved
		}()
		hn.wantStatus(hn.as(alice, "PATCH", renamePath(id), `{"label":"Gone"}`), 404, "not_found")
	})
	t.Run("a store error is a 500", func(t *testing.T) {
		hn.store.failRenameDest = errors.New("db down")
		defer func() { hn.store.failRenameDest = nil }()
		hn.wantStatus(hn.as(alice, "PATCH", renamePath(id), `{"label":"Broken"}`), 500, "")
	})
	t.Run("cross-site and non-JSON are refused on the real route", func(t *testing.T) {
		before := hn.store.dests[0].Label
		rec := hn.do(req{method: "PATCH", path: renamePath(id), body: `{"label":"Evil"}`, json: true,
			header: map[string]string{"X-Test-Email": alice, "Origin": "https://evil.example"}})
		hn.wantStatus(rec, 403, "cross_site")
		rec = hn.do(req{method: "PATCH", path: renamePath(id), body: `{"label":"Evil"}`,
			header: map[string]string{"X-Test-Email": alice, "Content-Type": "text/plain"}})
		hn.wantStatus(rec, 415, "unsupported_media_type")
		if hn.store.dests[0].Label != before {
			t.Fatalf("label = %q, want %q", hn.store.dests[0].Label, before)
		}
	})
}

func TestDiscordAndWebhookJSONHasNoDeviceFields(t *testing.T) {
	hn := newHarness(t)
	hn.addDest(alice, "discord", discordURL)
	rec := hn.as(alice, "GET", "/api/notify/destinations", "")
	hn.wantStatus(rec, 200, "")
	for _, key := range []string{"device_type", "standalone", "created_at", "last_sent_at"} {
		if strings.Contains(rec.Body.String(), key) {
			t.Fatalf("a discord row carries %q: %s", key, rec.Body.String())
		}
	}
}

func TestListDestinationsPushRowCarriesDeviceFields(t *testing.T) {
	hn, _, fx := pushHarness(t)
	hn.wantRegister(alice, registerBody(fx, fx.Fingerprint.Endpoint, "Safari on iPhone", 0), 201, "")
	hn.store.dests[0].LastSentAt = pgtype.Timestamptz{Time: fakeSentAt, Valid: true}
	rec := hn.as(alice, "GET", "/api/notify/destinations", "")
	hn.wantStatus(rec, 200, "")
	for _, want := range []string{`"device_type":"Safari on iPhone"`, `"created_at":"2026-12-01T08:00:00Z"`, `"last_sent_at":"2026-12-20T09:30:00Z"`} {
		if !strings.Contains(rec.Body.String(), want) {
			t.Fatalf("list lacks %s: %s", want, rec.Body.String())
		}
	}
}

// wantMarkCalls asserts the fake store saw exactly these MarkWebPushSent calls.
func wantMarkCalls(t *testing.T, s *fakeStore, want ...[]int64) {
	t.Helper()
	if fmt.Sprint(s.markSentCalls) != fmt.Sprint(want) {
		t.Fatalf("MarkWebPushSent calls = %v, want %v", s.markSentCalls, want)
	}
}

func TestDestinationTestMarksOnlyTheAcceptedDevice(t *testing.T) {
	hn := newHarness(t)
	useClock(hn)
	a := hn.addWebPush(alice)
	hn.addWebPush(alice)

	hn.wantStatus(hn.as(alice, "POST", destTestPath(a), `{}`), 200, "")
	wantMarkCalls(t, hn.store, []int64{901})
	if !hn.store.dests[0].LastSentAt.Valid || hn.store.dests[1].LastSentAt.Valid {
		t.Fatalf("last_sent_at = %+v, %+v", hn.store.dests[0].LastSentAt, hn.store.dests[1].LastSentAt)
	}
}

func TestDestinationTestRejectedSendMarksNothing(t *testing.T) {
	hn := newHarness(t)
	useClock(hn)
	a := hn.addWebPush(alice)
	hn.notifs.sendErrs = []error{&platform.NotifsError{Status: 500}}
	hn.as(alice, "POST", destTestPath(a), `{}`)
	wantMarkCalls(t, hn.store)
	if hn.store.dests[0].LastSentAt.Valid {
		t.Fatal("a rejected send set last_sent_at")
	}
}

func TestDestinationTestFailedMarkKeepsTheAnswer(t *testing.T) {
	hn := newHarness(t)
	useClock(hn)
	a := hn.addWebPush(alice)
	hn.store.failMarkSent = errors.New("db down")
	hn.wantStatus(hn.as(alice, "POST", destTestPath(a), `{}`), 200, "")
	if len(hn.notifs.sends) != 1 {
		t.Fatalf("sends = %d", len(hn.notifs.sends))
	}
}

func TestDateTestMarksTheDevice(t *testing.T) {
	hn, dateID, destID := dateTestFx(t)
	rec := hn.dateTest(alice, dateID, destID)
	if rec.Code != 204 {
		t.Fatalf("date test = %d %s", rec.Code, rec.Body.String())
	}
	wantMarkCalls(t, hn.store, []int64{901})
	hn.store.failMarkSent = errors.New("db down")
	useClockAfterCooldown(hn)
	if rec := hn.dateTest(alice, dateID, destID); rec.Code != 204 {
		t.Fatalf("with a failing mark write = %d %s", rec.Code, rec.Body.String())
	}
}

func TestDateTestRejectedSendMarksNothing(t *testing.T) {
	hn, dateID, destID := dateTestFx(t)
	hn.notifs.sendErrs = []error{&platform.NotifsError{Status: 500}}
	if rec := hn.dateTest(alice, dateID, destID); rec.Code == 204 {
		t.Fatal("the send should have failed")
	}
	wantMarkCalls(t, hn.store)
}

// useClockAfterCooldown moves the harness clock past the test cooldown.
func useClockAfterCooldown(hn *harness) {
	c := useClock(hn)
	*c = c.Add(24 * time.Hour)
}

func (f *notifyFx) addPush(notifsID int64) {
	f.store.dests = append(f.store.dests, fDest{ID: notifsID + 100, UserID: 2, NotifsID: notifsID, Kind: "webpush", Label: "p", Hint: "abc",
		Fingerprint: fmt.Sprintf("%032x", notifsID)})
}

func TestNotifyBatchMarksTheAcceptedDevices(t *testing.T) {
	t.Run("all accepted", func(t *testing.T) {
		f := newNotifyFx(t, 2)
		f.addPush(501)
		f.addPush(502)
		f.addDest(503) // a discord device is in the envelope but never a push row
		f.mustRun()
		if len(f.store.markSentCalls) != 1 || !slices.Equal(sorted(f.store.markSentCalls[0]), []int64{501, 502, 503}) {
			t.Fatalf("calls = %v", f.store.markSentCalls)
		}
		if !f.store.dests[0].LastSentAt.Valid || !f.store.dests[1].LastSentAt.Valid || f.store.dests[2].LastSentAt.Valid {
			t.Fatalf("dests = %+v", f.store.dests)
		}
	})
	t.Run("stale device dropped, retry marks only the survivor", func(t *testing.T) {
		f := newNotifyFx(t, 2)
		f.addPush(501)
		f.addPush(502)
		f.n.sendResults = []error{errNoPersonalDst, nil}
		f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable, 502: platform.DestDeliverable}
		f.mustRun()
		wantMarkCalls(t, f.store, []int64{502})
		if f.store.dests[0].LastSentAt.Valid || !f.store.dests[1].LastSentAt.Valid {
			t.Fatalf("dests = %+v", f.store.dests)
		}
	})
	t.Run("a rejected send marks nothing", func(t *testing.T) {
		f := newNotifyFx(t, 2)
		f.addPush(501)
		f.n.sendResults = []error{nerr(500, "boom")}
		if err := f.run(); err == nil {
			t.Fatal("want the retryable error")
		}
		wantMarkCalls(t, f.store)
	})
	t.Run("a failing write is a warning and never a second send", func(t *testing.T) {
		f := newNotifyFx(t, 2)
		f.addPush(501)
		f.store.failMarkSent = errors.New("db down")
		f.mustRun()
		if len(f.n.sent) != 1 {
			t.Fatalf("sends = %d, want 1", len(f.n.sent))
		}
		f.wantLog("mark webpush sent failed")
		f.wantLog("user_id=2")
		f.wantLog("count=1")
	})
}

func sorted(ids []int64) []int64 {
	out := slices.Clone(ids)
	slices.Sort(out)
	return out
}

func TestReminderSendMarksAcceptedDevicesAndSurvivesAFailedWrite(t *testing.T) {
	f := newSendFx(t)
	for i, id := range []int64{501, 502} {
		f.store.dests = append(f.store.dests, fDest{ID: int64(100 + i), UserID: 1, NotifsID: id, Kind: "webpush", Label: "p", Hint: "abc",
			Fingerprint: fmt.Sprintf("%032x", id)})
	}
	f.n.sendResults = []error{errNoPersonalDst, nil}
	f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable, 502: platform.DestDeliverable}
	f.store.failMarkSent = errors.New("db down")
	f.mustRun()
	f.wantRows("sent")
	wantMarkCalls(t, f.store, []int64{502})
}
