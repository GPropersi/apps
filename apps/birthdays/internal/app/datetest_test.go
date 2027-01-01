package app

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// Fake knobs the cases below set (all already on the fakes, none added):
//   - hub gone:           fakeNotifs.sendErrs = [422 MsgNoPersonalDst] and no fakeNotifs.state entry (the lookup says DestGone);
//     the local row then goes through fakeStore.DeleteOwnDestination.
//   - hub undeliverable:  the same send error plus fakeNotifs.state[notifsID] = DestUndeliverable (the row is marked stale).
//   - row gone first:     fakeStore.deleteReportsZero (the delete reports 0 rows, the re-read finds no row: still gone).
//   - row replaced:       fakeNotifs.onLookup rewrites the row's notifs_id before the stale write (0 rows, re-read changed).
//   - store error:        fakeStore.failStaleDest (500 internal through the reused stale path).
//   - zone failure:       Server.Zones = failingZones{}.
//   - no hub client:      Server.Notifs = nil. No return URL: Server.NotifsReturnURL = "".

const dateTestReturnURL = "https://dates.example.test/"

var errZoneBoom = errors.New("zone boom")

// failingZones hands out a lookup that always fails.
type failingZones struct{}

func (failingZones) newLookup() zoneLookup { return failingZone{} }

type failingZone struct{}

func (failingZone) get(int64, string) (*time.Location, error) { return nil, errZoneBoom }

// recordingZones remembers every lookup it handed out, to prove each request gets its own.
type recordingZones struct {
	mu   sync.Mutex
	made []*recordedZone
}

type recordedZone struct{ n int }

func (z *recordedZone) get(int64, string) (*time.Location, error) { return time.UTC, nil }

func (r *recordingZones) newLookup() zoneLookup {
	r.mu.Lock()
	defer r.mu.Unlock()
	z := &recordedZone{n: len(r.made)}
	r.made = append(r.made, z)
	return z
}

func dateTestPath(id int64) string { return fmt.Sprintf("/api/birthdays/%d/test", id) }

func dateTestBody(dest int64) string { return fmt.Sprintf(`{"destination_id":%d}`, dest) }

// addWebPush gives email a web push device (a real registered row would need a subscription) and returns its local id.
func (hn *harness) addWebPush(email string) int64 {
	hn.t.Helper()
	id := hn.addDest(email, "webhook", webhookURL).Destination.ID
	for i := range hn.store.dests {
		if hn.store.dests[i].ID == id {
			hn.store.dests[i].Kind = "webpush"
			hn.store.dests[i].Fingerprint = fmt.Sprintf("%032x", id)
		}
	}
	return id
}

// dateTestFx is alice's yearly date Sam (Nov 21) and her web push device, at 2026-11-27 12:00 UTC.
func dateTestFx(t *testing.T) (hn *harness, dateID, destID int64) {
	t.Helper()
	hn = newHarnessWith(t, func(s *Server) { s.NotifsReturnURL = dateTestReturnURL })
	useClock(hn)
	dateID = hn.create(alice, sam).ID
	destID = hn.addWebPush(alice)
	return hn, dateID, destID
}

func (hn *harness) dateTest(email string, dateID, destID int64) *httptest.ResponseRecorder {
	hn.t.Helper()
	return hn.as(email, "POST", dateTestPath(dateID), dateTestBody(destID))
}

func (hn *harness) wantNoRecords() {
	hn.t.Helper()
	if len(hn.store.remSent) != 0 || len(hn.store.jobRuns) != 0 {
		hn.t.Fatalf("a date test wrote records: remSent=%d jobRuns=%d", len(hn.store.remSent), len(hn.store.jobRuns))
	}
}

func TestDateTestSendsTheRealReminderToOneDevice(t *testing.T) {
	hn, dateID, destID := dateTestFx(t)
	hn.addDest(alice, "discord", discordURL)
	remindersBefore := len(hn.store.reminders)

	rec := hn.dateTest(alice, dateID, destID)
	hn.wantStatus(rec, 204, "")
	if rec.Body.Len() != 0 {
		t.Fatalf("body = %q, want none", rec.Body.String())
	}
	if len(hn.notifs.sends) != 1 {
		t.Fatalf("sends = %d, want 1", len(hn.notifs.sends))
	}
	m := hn.notifs.sends[0]
	if m.Via != "personal" || m.Channel != "all" || len(m.PersonalDestinationIDs) != 1 || m.PersonalDestinationIDs[0] != 901 ||
		m.Recipient != alice {
		t.Fatalf("message = %+v", m)
	}
	if want := fmt.Sprintf("test-date-%d-%d-%d-%d", dateID, hn.uid(alice), destID, hn.srv.Now().UnixNano()); m.IdempotencyKey != want {
		t.Fatalf("key = %q, want %q", m.IdempotencyKey, want)
	}
	rc, err := hn.store.GetReminderContext(t.Context(), db.GetReminderContextParams{UserID: hn.uid(alice), BirthdayID: dateID})
	if err != nil {
		t.Fatal(err)
	}
	// Nov 27 2026 12:00 UTC is Nov 27 in the viewer's zone, so the next Nov 21 is 2027-11-21.
	occ, days, ok, err := nextReminderOccurrence(rc, hn.uid(alice), hn.srv.Now(), newZoneCache(hn.srv.Logger))
	if err != nil || !ok {
		t.Fatalf("occurrence: ok=%v err=%v", ok, err)
	}
	title, body, url := reminderContent(rc, dateID, occ, days, dateTestReturnURL)
	if m.Title != title || m.Body != body || m.URL != url || url == "" {
		t.Fatalf("content = %q / %q / %q, want %q / %q / %q", m.Title, m.Body, m.URL, title, body, url)
	}
	hn.wantNoRecords()
	if len(hn.store.reminders) != remindersBefore {
		t.Fatal("a date test changed the reminder settings")
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("the answer is cacheable")
	}
}

func TestDateTestEachOwnerTestsTheirOwnDevice(t *testing.T) {
	hn, dateID, aliceDev := dateTestFx(t)
	bobDev := hn.addWebPush(bob)
	bobDate := hn.create(bob, sam).ID

	hn.wantStatus(hn.dateTest(alice, dateID, aliceDev), 204, "")
	hn.wantStatus(hn.dateTest(bob, bobDate, bobDev), 204, "")
	if len(hn.notifs.sends) != 2 || hn.notifs.sends[1].Recipient != bob {
		t.Fatalf("sends = %+v", hn.notifs.sends)
	}
	// One owner cannot reach another's device, even on their own date.
	hn.wantStatus(hn.dateTest(bob, bobDate, aliceDev), 404, "destination_not_found")
	hn.wantStatus(hn.dateTest(alice, dateID, bobDev), 404, "destination_not_found")
	// Another person's date is not visible at all.
	hn.wantStatus(hn.dateTest(bob, dateID, bobDev), 404, "not_found")
	carolDev := hn.addWebPush(carol)
	hn.wantStatus(hn.dateTest(carol, dateID, carolDev), 404, "not_found")
	if len(hn.notifs.sends) != 2 {
		t.Fatalf("sends = %d, want 2", len(hn.notifs.sends))
	}
}

func TestDateTestRejectionsSendNothingAndKeepTheCooldownFree(t *testing.T) {
	hn, dateID, destID := dateTestFx(t)
	hookID := hn.addDest(alice, "webhook", webhookURL).Destination.ID
	staleID := hn.addWebPush(alice)
	for i := range hn.store.dests {
		if hn.store.dests[i].ID == staleID {
			hn.store.dests[i].Stale = true
		}
	}
	cases := []struct {
		name   string
		path   string
		body   string
		status int
		code   string
	}{
		{"not json", dateTestPath(dateID), `nope`, 400, "invalid_destination"},
		{"empty object", dateTestPath(dateID), `{}`, 400, "invalid_destination"},
		{"zero", dateTestPath(dateID), `{"destination_id":0}`, 400, "invalid_destination"},
		{"negative", dateTestPath(dateID), `{"destination_id":-3}`, 400, "invalid_destination"},
		{"bad path id", "/api/birthdays/abc/test", dateTestBody(destID), 404, "not_found"},
		{"no such date", dateTestPath(999), dateTestBody(destID), 404, "not_found"},
		{"no such device", dateTestPath(dateID), dateTestBody(999), 404, "destination_not_found"},
		{"webhook device", dateTestPath(dateID), dateTestBody(hookID), 409, "not_webpush"},
		{"stale device", dateTestPath(dateID), dateTestBody(staleID), 409, "destination_stale"},
	}
	for _, c := range cases {
		hn.wantStatus(hn.as(alice, "POST", c.path, c.body), c.status, c.code)
	}
	if len(hn.notifs.sends) != 0 {
		t.Fatalf("a rejected request reached delivery: %d sends", len(hn.notifs.sends))
	}
	hn.wantStatus(hn.dateTest(bob, dateID, destID), 404, "not_found") // another person's date
	// An invisible date answers 404 before the body is even read (no 400 that would leak the date exists).
	hn.wantStatus(hn.as(bob, "POST", dateTestPath(dateID), `nope`), 404, "not_found")
	// No rejection consumed a limiter key for the exact person, date and device it named.
	uid := hn.uid(alice)
	for _, dev := range []int64{destID, hookID, staleID, 999} {
		if _, ok := hn.srv.limiter().Allow(fmt.Sprintf("%d|date-%d-dst-%d", uid, dateID, dev)); !ok {
			t.Fatalf("a rejection consumed the cooldown for device %d", dev)
		}
	}
}

func TestDateTestPastOneOffIsDatePassedAndKeepsTheCooldownFree(t *testing.T) {
	hn, dateID, destID := dateTestFx(t)
	hn.store.birthdays[0].OneOff = true // Nov 21 1990, one-off: no future occurrence
	hn.wantStatus(hn.dateTest(alice, dateID, destID), 409, "date_passed")
	if len(hn.notifs.sends) != 0 {
		t.Fatal("sent a reminder for a past date")
	}
	hn.store.birthdays[0].OneOff = false
	hn.wantStatus(hn.dateTest(alice, dateID, destID), 204, "")
}

func TestDateTestFailsClosedWithoutAReturnUrlOrAHubClient(t *testing.T) {
	t.Run("empty return url", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		hn.srv.NotifsReturnURL = ""
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 500, "notify_unavailable")
		if len(hn.notifs.sends) != 0 {
			t.Fatal("sent a link-less test")
		}
		logs := hn.logs.String()
		if !strings.Contains(logs, `step="date test return url"`) || !strings.Contains(logs, fmt.Sprintf("destination_id=%d", destID)) ||
			strings.Contains(logs, "class=no_client") {
			t.Fatalf("logs:\n%s", logs)
		}
		hn.srv.NotifsReturnURL = dateTestReturnURL
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 204, "") // the refusal left the cooldown free
	})
	t.Run("nil notifs", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		hn.srv.Notifs = nil
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 500, "notify_unavailable")
		if !strings.Contains(hn.logs.String(), fmt.Sprintf("destination_id=%d", destID)) {
			t.Fatalf("logs lack the destination id:\n%s", hn.logs.String())
		}
		hn.srv.Notifs = hn.notifs
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 204, "") // the refusal left the cooldown free
	})
}

func TestDateTestZoneFailureIsNotifyUnavailableNotDatePassed(t *testing.T) {
	hn, dateID, destID := dateTestFx(t)
	hn.srv.Zones = failingZones{}
	hn.wantStatus(hn.dateTest(alice, dateID, destID), 500, "notify_unavailable")
	if len(hn.notifs.sends) != 0 {
		t.Fatal("sent after a zone failure")
	}
	hn.srv.Zones = nil
	hn.wantStatus(hn.dateTest(alice, dateID, destID), 204, "") // no limiter key was consumed before the failure
}

func TestDateTestEachRequestGetsItsOwnZoneLookup(t *testing.T) {
	hn, dateID, destID := dateTestFx(t)
	second := hn.addWebPush(alice)
	rz := &recordingZones{}
	hn.srv.Zones = rz
	hn.wantStatus(hn.dateTest(alice, dateID, destID), 204, "")
	hn.wantStatus(hn.dateTest(alice, dateID, second), 204, "")
	if len(rz.made) != 2 || rz.made[0] == rz.made[1] {
		t.Fatalf("lookups handed out = %d, want 2 distinct", len(rz.made))
	}
	// The real factory (Server.Zones nil) also gives each call its own cache.
	real := zoneCacheFactory{log: hn.srv.Logger}
	if real.newLookup() == real.newLookup() {
		t.Fatal("the real factory shared one zone cache")
	}
}

func TestDateTestRealZoneFactoryIsSafeUnderConcurrency(t *testing.T) {
	hn, dateID, _ := dateTestFx(t)
	uid := hn.uid(alice)
	const n = 20
	ids := make([]int64, n)
	for i := range n {
		id := int64(1000 + i)
		ids[i] = id
		hn.store.dests = append(hn.store.dests, fDest{ID: id, UserID: uid, NotifsID: 5000 + id, Kind: "webpush", Label: "d",
			Fingerprint: fmt.Sprintf("%032x", id)})
	}
	codes := make([]int, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = hn.dateTest(alice, dateID, ids[i]).Code
		}()
	}
	wg.Wait()
	for _, c := range codes {
		if c != http.StatusNoContent {
			t.Fatalf("codes = %v, want all 204", codes)
		}
	}
	if len(hn.notifs.sends) != n {
		t.Fatalf("sends = %d, want %d", len(hn.notifs.sends), n)
	}
}

func TestDateTestSendErrorMapping(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		status int
		code   string
	}{
		{"hub 429", nerr(429, "slow down"), 429, "rate_limited"},
		{"hub 503", nerr(503, "down"), 500, "notify_unavailable"},
		{"hub 409", nerr(409, "disabled"), 500, "notify_unavailable"},
		{"unconfigured", platform.ErrNotifsUnconfigured, 500, "notify_unavailable"},
		{"other 422", nerr(422, "something else"), 500, "notify_unavailable"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			hn, dateID, destID := dateTestFx(t)
			hn.notifs.sendErrs = []error{c.err}
			rec := hn.dateTest(alice, dateID, destID)
			hn.wantStatus(rec, c.status, c.code)
			if rec.Header().Get("Retry-After") != "" {
				t.Fatal("a hub 429 carries no Retry-After")
			}
			if c.status == 500 && !strings.Contains(hn.logs.String(), fmt.Sprintf("destination_id=%d", destID)) {
				t.Fatalf("the failure Warn lacks the destination id:\n%s", hn.logs.String())
			}
			if len(hn.notifs.sends) != 1 || hn.store.dests[0].Stale || hn.notifs.lookups != 0 {
				t.Fatalf("sends=%d stale=%v lookups=%d", len(hn.notifs.sends), hn.store.dests[0].Stale, hn.notifs.lookups)
			}
		})
	}
}

func TestDateTestDeviceGoneOrStale(t *testing.T) {
	gone := nerr(422, platform.MsgNoPersonalDst)
	t.Run("hub says gone removes the row and answers destination_not_found", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		hn.notifs.sendErrs = []error{gone}
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 404, "destination_not_found")
		if len(hn.store.dests) != 0 || hn.notifs.deletes != 0 {
			t.Fatalf("dests=%d remote deletes=%d", len(hn.store.dests), hn.notifs.deletes)
		}
	})
	t.Run("row deleted first is still destination_not_found", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		hn.store.deleteReportsZero = true
		hn.notifs.sendErrs = []error{gone}
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 404, "destination_not_found")
	})
	t.Run("undeliverable marks it stale", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		hn.notifs.state = map[int64]platform.DestinationState{901: platform.DestUndeliverable}
		hn.notifs.sendErrs = []error{gone}
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 409, "destination_stale")
		if !hn.store.dests[0].Stale {
			t.Fatal("the row was not marked stale")
		}
		if strings.Contains(hn.logs.String(), "date test destination changed") {
			t.Fatalf("a stale 409 logged destination changed:\n%s", hn.logs.String())
		}
	})
	t.Run("lookup error is notify_unavailable with the id logged", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		hn.notifs.lookupErr = nerr(503, "x")
		hn.notifs.sendErrs = []error{gone}
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 500, "notify_unavailable")
		if !strings.Contains(hn.logs.String(), `step="date test lookup"`) || hn.store.dests[0].Stale {
			t.Fatalf("stale=%v logs:\n%s", hn.store.dests[0].Stale, hn.logs.String())
		}
	})
	t.Run("deliverable is notify_unavailable with the id logged", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		hn.notifs.state = map[int64]platform.DestinationState{901: platform.DestDeliverable}
		hn.notifs.sendErrs = []error{gone}
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 500, "notify_unavailable")
		if !strings.Contains(hn.logs.String(), fmt.Sprintf("destination_id=%d", destID)) {
			t.Fatalf("logs lack the destination id:\n%s", hn.logs.String())
		}
	})
	t.Run("row replaced meanwhile is destination_changed and logged with the id", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		hn.notifs.state = map[int64]platform.DestinationState{901: platform.DestUndeliverable}
		hn.notifs.onLookup = func() { hn.store.rewriteNotifsID(destID, 777) }
		hn.notifs.sendErrs = []error{gone}
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 409, "destination_changed")
		logs := hn.logs.String()
		if !strings.Contains(logs, "date test destination changed") || !strings.Contains(logs, fmt.Sprintf("destination_id=%d", destID)) {
			t.Fatalf("logs:\n%s", logs)
		}
	})
	t.Run("a store error on the stale write is internal and not logged as changed", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		hn.notifs.state = map[int64]platform.DestinationState{901: platform.DestUndeliverable}
		hn.store.failStaleDest = errBoom
		hn.notifs.sendErrs = []error{gone}
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 500, "internal")
		if strings.Contains(hn.logs.String(), "date test destination changed") {
			t.Fatalf("an internal error logged destination changed:\n%s", hn.logs.String())
		}
	})
}

func TestDateTestStoreErrors(t *testing.T) {
	// Each case fails one store read; no send goes out and no cooldown is consumed, so the retry after the fault clears sends.
	cases := map[string]func(hn *harness) (clear func()){
		"GetOwnDestination fails": func(hn *harness) func() {
			hn.store.failGetOwnDest = errBoom
			return func() { hn.store.failGetOwnDest = nil }
		},
		"GetReminderContext fails": func(hn *harness) func() {
			hn.store.failGetReminderCtx = errBoom
			return func() { hn.store.failGetReminderCtx = nil }
		},
	}
	for name, fail := range cases {
		t.Run(name, func(t *testing.T) {
			hn, dateID, destID := dateTestFx(t)
			clear := fail(hn)
			hn.wantStatus(hn.dateTest(alice, dateID, destID), 500, "internal")
			if len(hn.notifs.sends) != 0 {
				t.Fatalf("sends = %d, want 0", len(hn.notifs.sends))
			}
			clear()
			hn.wantStatus(hn.dateTest(alice, dateID, destID), 204, "")
			if len(hn.notifs.sends) != 1 {
				t.Fatalf("sends after retry = %d, want 1 (the cooldown was consumed)", len(hn.notifs.sends))
			}
		})
	}
	t.Run("GetReminderContext no rows is 404 not_found and sends nothing", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		hn.store.failGetReminderCtx = pgx.ErrNoRows
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 404, "not_found")
		if len(hn.notifs.sends) != 0 {
			t.Fatalf("sends = %d, want 0", len(hn.notifs.sends))
		}
	})
}

func TestDateTestCooldown(t *testing.T) {
	t.Run("repeat is 429 with Retry-After and no second send", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		now := useClock(hn)
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 204, "")
		*now = now.Add(12 * time.Second)
		rec := hn.dateTest(alice, dateID, destID)
		hn.wantStatus(rec, 429, "rate_limited")
		if got := rec.Header().Get("Retry-After"); got != "18" {
			t.Fatalf("Retry-After = %q, want 18", got)
		}
		if len(hn.notifs.sends) != 1 {
			t.Fatalf("sends = %d", len(hn.notifs.sends))
		}
		*now = now.Add(18 * time.Second)
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 204, "")
		if len(hn.notifs.sends) != 2 || hn.notifs.sends[0].IdempotencyKey == hn.notifs.sends[1].IdempotencyKey {
			t.Fatalf("two tests must use different keys: %+v", hn.notifs.sends)
		}
	})
	t.Run("a failed send counts", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		hn.notifs.sendErrs = []error{nerr(503, "x")}
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 500, "notify_unavailable")
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 429, "rate_limited")
		if len(hn.notifs.sends) != 1 {
			t.Fatalf("sends = %d", len(hn.notifs.sends))
		}
	})
	t.Run("independent per date and per device", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		otherDate := hn.create(alice, sam).ID
		otherDev := hn.addWebPush(alice)
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 204, "")
		hn.wantStatus(hn.dateTest(alice, otherDate, destID), 204, "")
		hn.wantStatus(hn.dateTest(alice, dateID, otherDev), 204, "")
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 429, "rate_limited")
	})
	t.Run("keys do not collide with the Settings test", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		hn.wantStatus(hn.as(alice, "POST", destTestPath(destID), `{}`), 200, "")
		hn.wantStatus(hn.dateTest(alice, dateID, destID), 204, "")
		hn.wantStatus(hn.as(alice, "POST", destTestPath(destID), `{}`), 429, "rate_limited")
		if len(hn.notifs.sends) != 2 {
			t.Fatalf("sends = %d, want 2", len(hn.notifs.sends))
		}
	})
	t.Run("concurrent calls on one date and device send once", func(t *testing.T) {
		hn, dateID, destID := dateTestFx(t)
		const n = 20
		codes := make([]int, n)
		var wg sync.WaitGroup
		for i := range n {
			wg.Add(1)
			go func() {
				defer wg.Done()
				codes[i] = hn.dateTest(alice, dateID, destID).Code
			}()
		}
		wg.Wait()
		ok, limited := 0, 0
		for _, c := range codes {
			switch c {
			case http.StatusNoContent:
				ok++
			case http.StatusTooManyRequests:
				limited++
			}
		}
		if ok != 1 || limited != n-1 || len(hn.notifs.sends) != 1 {
			t.Fatalf("ok=%d limited=%d sends=%d, want 1, %d, 1", ok, limited, len(hn.notifs.sends), n-1)
		}
	})
}

func TestDateTestFailuresAreLoggedWithoutSecrets(t *testing.T) {
	hn, dateID, destID := dateTestFx(t)
	const echoed = "secrets.url " + webhookURL + " signing_secret=SIGNSECRET-echo "
	hn.notifs.sendErrs = []error{nerr(503, echoed)}
	hn.wantStatus(hn.dateTest(alice, dateID, destID), 500, "notify_unavailable")
	logs := hn.logs.String()
	if !strings.Contains(logs, "notify failed") || !strings.Contains(logs, fmt.Sprintf("destination_id=%d", destID)) {
		t.Fatalf("the failure was not logged with the destination id:\n%s", logs)
	}
	for _, secret := range []string{webhookURL, "hooks.example.test", "SIGNSECRET", alice, "secrets.url", dateTestReturnURL, "Sam Rivera", fmt.Sprintf("%032x", destID)} {
		if strings.Contains(logs, secret) {
			t.Fatalf("the log contains %q:\n%s", secret, logs)
		}
	}
}

// The test send and the hourly job build the same words and link for one date, viewer and occurrence.
func TestDateTestEqualsWhatSendReminderSends(t *testing.T) {
	f := newSendFx(t)
	f.j.ReturnURL = dateTestReturnURL
	f.mustRun()
	if len(f.n.sent) != 1 {
		t.Fatalf("job sends = %d", len(f.n.sent))
	}
	job := f.n.sent[0]

	f.store.dests = append(f.store.dests, fDest{ID: 100, UserID: 1, NotifsID: 41, Kind: "webpush", Label: "d", Fingerprint: fmt.Sprintf("%032x", 100)})
	hn := newHarnessWith(t, func(s *Server) {
		s.Store, s.Tx, s.NotifsReturnURL = f.store, f.store, dateTestReturnURL
		s.Now = func() time.Time { return time.Date(2026, 11, 20, 16, 0, 0, 0, time.UTC) } // 8 AM in Los Angeles, as the job ran
	})
	hn.wantStatus(hn.as("sam@example.test", "POST", dateTestPath(1), dateTestBody(100)), 204, "")
	if len(hn.notifs.sends) != 1 {
		t.Fatalf("test sends = %d", len(hn.notifs.sends))
	}
	test := hn.notifs.sends[0]
	if job.Title == "" || job.Body == "" {
		t.Fatalf("job wording is empty: %+v", job)
	}
	if test.Title != job.Title || test.Body != job.Body || test.URL != job.URL || job.URL == "" {
		t.Fatalf("test = %q / %q / %q, job = %q / %q / %q", test.Title, test.Body, test.URL, job.Title, job.Body, job.URL)
	}
	if len(f.store.remSent) != 1 {
		t.Fatalf("reminders_sent = %d, want only the job's row", len(f.store.remSent))
	}
}
