package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/tmplgoreact/internal/app/db"
	"github.com/gpropersi/apps/apps/tmplgoreact/internal/platform"
)

// Compare-and-set on destinations.notifs_id: every stale write and delete made with an outdated notifs id changes
// nothing, and the handlers answer from a re-read by id (gone, changed, unchanged, or a failed re-read).

const (
	casNewNotifsID = 777
	casOldNotifsID = 101 // the first id the fake notifier hands out
)

// casCase is one caller of SetOwnDestinationStale/DeleteOwnDestination that re-reads after a zero-row result.
type casCase struct {
	name    string
	method  string
	suffix  string
	arm     func(e *notifsEnv) // prepares the notifier so the caller reaches its write
	hook    func(e *notifsEnv, fn func())
	goneAns int // status when the row was deleted in between
	// wantStale is the stale flag the untouched row must still have.
	wantStale bool
}

func casCases() []casCase {
	noDst := &platform.NotifsError{Status: 422, Message: platform.MsgNoPersonalDst}
	onLookup := func(e *notifsEnv, fn func()) { e.n.onLookup = fn }
	return []casCase{
		{
			name: "remove", method: "DELETE", suffix: "",
			arm:     func(e *notifsEnv) {},
			hook:    func(e *notifsEnv, fn func()) { e.n.onDelete = fn },
			goneAns: 200,
		},
		{
			name: "check gone-delete", method: "POST", suffix: "/check",
			arm:       func(e *notifsEnv) { e.n.gone = map[int64]bool{casOldNotifsID: true} },
			hook:      onLookup,
			goneAns:   404,
			wantStale: true,
		},
		{
			name: "check clear-stale", method: "POST", suffix: "/check",
			arm:       func(e *notifsEnv) { e.n.lookups = map[int64]bool{casOldNotifsID: true} },
			hook:      onLookup,
			goneAns:   404,
			wantStale: true,
		},
		{
			name: "test gone-delete", method: "POST", suffix: "/test",
			arm:     func(e *notifsEnv) { e.n.sendErrs = []error{noDst}; e.n.gone = map[int64]bool{casOldNotifsID: true} },
			hook:    onLookup,
			goneAns: 404,
		},
		{
			name: "test stale", method: "POST", suffix: "/test",
			arm:     func(e *notifsEnv) { e.n.sendErrs = []error{noDst} },
			hook:    onLookup,
			goneAns: 404,
		},
	}
}

// casEnv holds one webhook destination (local id, notifs id 101) for the caller, armed for the case.
func casEnv(t *testing.T, c casCase) (*notifsEnv, int64) {
	t.Helper()
	e := newNotifsEnv(t, "demo")
	id := e.addDest(t, "webhook")
	if c.wantStale || strings.HasPrefix(c.name, "check") {
		e.setStale(id, true)
	}
	c.arm(e)
	return e, id
}

func (c casCase) request(id int64) req {
	return req{method: c.method, path: destPath(id, c.suffix), json: true, body: `{}`}
}

func (e *notifsEnv) wantNoLeak(id int64, line string) {
	e.t.Helper()
	logs := e.logs.String()
	if !strings.Contains(logs, line) || !strings.Contains(logs, fmt.Sprintf("destination_id=%d", id)) {
		e.t.Fatalf("logs lack %q with the destination id:\n%s", line, logs)
	}
	for _, secret := range []string{hookURL(), "sekret-path", "hooks.example.test"} {
		if strings.Contains(logs, secret) {
			e.t.Fatalf("logs leak %q:\n%s", secret, logs)
		}
	}
}

func (e *notifsEnv) onlyRow(t *testing.T) (notifsID int64, stale bool) {
	t.Helper()
	e.store.mu.Lock()
	defer e.store.mu.Unlock()
	if len(e.store.dests) != 1 {
		t.Fatalf("rows = %+v, want exactly one", e.store.dests)
	}
	return e.store.dests[0].notifsID, e.store.dests[0].stale
}

func TestDestinationCASReplacedBetweenReadAndWrite(t *testing.T) {
	for _, c := range casCases() {
		t.Run(c.name, func(t *testing.T) {
			e, id := casEnv(t, c)
			c.hook(e, func() { e.store.rewriteNotifsID(id, casNewNotifsID) })
			rec := e.do(c.request(id))
			wantError(t, rec.Code, rec.Body.String(), "destination_changed", rec)
			if rec.Code != 409 {
				t.Fatalf("= %d %s, want 409", rec.Code, rec.Body.String())
			}
			if nid, stale := e.onlyRow(t); nid != casNewNotifsID || stale != c.wantStale {
				t.Fatalf("row touched: notifs_id %d stale %v", nid, stale)
			}
			if c.name == "remove" {
				e.wantNoLeak(id, "destination changed during remove")
			}
		})
	}
}

func TestDestinationCASRowDeletedBetweenReadAndWrite(t *testing.T) {
	for _, c := range casCases() {
		t.Run(c.name, func(t *testing.T) {
			e, id := casEnv(t, c)
			fired := false
			c.hook(e, func() { fired = true; e.deleteRow(id) })
			rec := e.do(c.request(id))
			if rows, _ := e.store.ListDestinations(context.Background(), testEmail); !fired || len(rows) != 0 {
				t.Fatalf("hook fired = %v, rows = %d, want fired and no rows", fired, len(rows))
			}
			if rec.Code != c.goneAns {
				t.Fatalf("= %d %s, want %d", rec.Code, rec.Body.String(), c.goneAns)
			}
			if c.goneAns == 404 {
				wantError(t, rec.Code, rec.Body.String(), "not_found", rec)
			}
		})
	}
}

func TestDestinationCASSameNotifsIDZeroRowsFailsClosed(t *testing.T) {
	for _, c := range casCases() {
		t.Run(c.name, func(t *testing.T) {
			e, id := casEnv(t, c)
			e.store.sameIDZero = &sameIDZeroKnob{}
			rec := e.do(c.request(id))
			wantError(t, rec.Code, rec.Body.String(), "internal", rec)
			if rec.Code != 500 {
				t.Fatalf("= %d %s, want 500", rec.Code, rec.Body.String())
			}
			if nid, stale := e.onlyRow(t); nid != casOldNotifsID || stale != c.wantStale {
				t.Fatalf("row touched: notifs_id %d stale %v", nid, stale)
			}
			e.wantNoLeak(id, "destination cas zero rows, row unchanged")
			if strings.Contains(e.logs.String(), "destination cas reread failed") {
				t.Fatal("the zero-rows case logged the reread-failed step")
			}
		})
	}
}

func TestDestinationCASRereadFailureFailsClosed(t *testing.T) {
	for _, c := range casCases() {
		t.Run(c.name, func(t *testing.T) {
			e, id := casEnv(t, c)
			e.store.sameIDZero = &sameIDZeroKnob{}
			e.store.getDestErr = &oneShot{}
			rec := e.do(c.request(id))
			wantError(t, rec.Code, rec.Body.String(), "internal", rec)
			if rec.Code != 500 {
				t.Fatalf("= %d %s, want 500", rec.Code, rec.Body.String())
			}
			if nid, stale := e.onlyRow(t); nid != casOldNotifsID || stale != c.wantStale {
				t.Fatalf("row touched: notifs_id %d stale %v", nid, stale)
			}
			e.wantNoLeak(id, "destination cas reread failed")
			if strings.Contains(e.logs.String(), "destination cas zero rows, row unchanged") {
				t.Fatal("the reread failure logged the zero-rows step")
			}
			if !e.store.getDestErr.fired.Load() {
				t.Fatal("the reread error knob was never consumed")
			}
		})
	}
}

// ---- webpush rows on the list and check routes, and the create refusal ---------------------------------------------------

func hexFingerprint(prefix string) string { return prefix + strings.Repeat("0", 32-len(prefix)) }

func (e *notifsEnv) seedRow(kind, label, hint, fingerprint string, notifsID int64, stale bool) int64 {
	row, _ := e.store.InsertDestination(context.Background(), db.InsertDestinationParams{
		Email: testEmail, NotifsID: notifsID, Kind: kind, Label: label, Hint: hint,
		Fingerprint: pgtype.Text{String: fingerprint, Valid: fingerprint != ""},
	})
	if stale {
		e.setStale(row.ID, true)
	}
	return row.ID
}

func TestListDestinationsWebPushFields(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	fresh, expired := hexFingerprint("ab12"), hexFingerprint("cd34")
	e.seedRow("discord", "Family", "abc", "", 5001, false)
	e.seedRow("webpush", "iPhone", "ab12", fresh, 5002, false)
	e.seedRow("webpush", "Laptop", "cd34", expired, 5003, true)
	e.seedRow("webhook", "Old", "xyz", "", 5004, true)

	rec := e.do(req{method: "GET", path: "/api/notify/destinations"})
	if rec.Code != 200 {
		t.Fatalf("= %d %s", rec.Code, rec.Body.String())
	}
	var raw struct {
		Destinations []json.RawMessage `json:"destinations"`
	}
	decode(t, rec.Body.String(), &raw)
	if len(raw.Destinations) != 4 {
		t.Fatalf("got %d rows", len(raw.Destinations))
	}
	want := []string{
		`{"id":1,"kind":"discord","label":"Family","hint":"abc","stale":false}`,
		`{"id":2,"kind":"webpush","label":"iPhone","hint":"ab12","stale":false,"fingerprint":"` + fresh + `","expired":false}`,
		`{"id":3,"kind":"webpush","label":"Laptop","hint":"cd34","stale":true,"fingerprint":"` + expired + `","expired":true}`,
		`{"id":4,"kind":"webhook","label":"Old","hint":"xyz","stale":true}`,
	}
	for i, w := range want {
		if got := string(raw.Destinations[i]); got != w {
			t.Errorf("row %d = %s, want %s", i+1, got, w)
		}
	}
	for _, banned := range []string{"endpoint", "p256dh", "auth", "keys"} {
		if strings.Contains(rec.Body.String(), banned) {
			t.Fatalf("list body mentions %q: %s", banned, rec.Body.String())
		}
	}
}

func TestCheckOfAWebPushRowAnswersWithFingerprintAndExpired(t *testing.T) {
	fp := hexFingerprint("ab12")
	type checked struct {
		Destination struct {
			Stale       bool   `json:"stale"`
			Fingerprint string `json:"fingerprint"`
			Expired     *bool  `json:"expired"`
		} `json:"destination"`
		Gone bool `json:"gone"`
	}

	t.Run("clear-stale", func(t *testing.T) {
		e := newNotifsEnv(t, "demo")
		id := e.seedRow("webpush", "iPhone", "ab12", fp, 5002, true)
		e.n.lookups = map[int64]bool{5002: true}
		rec := e.do(ntfyPost(destPath(id, "/check")))
		var got checked
		decode(t, rec.Body.String(), &got)
		if rec.Code != 200 || got.Destination.Stale || got.Destination.Expired == nil || *got.Destination.Expired || got.Destination.Fingerprint != fp {
			t.Fatalf("= %d %s", rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), `"expired":false`) {
			t.Fatalf("expired:false must be present: %s", rec.Body.String())
		}
	})
	t.Run("still stale", func(t *testing.T) {
		e := newNotifsEnv(t, "demo")
		id := e.seedRow("webpush", "iPhone", "ab12", fp, 5002, true)
		rec := e.do(ntfyPost(destPath(id, "/check")))
		var got checked
		decode(t, rec.Body.String(), &got)
		if rec.Code != 200 || !got.Destination.Stale || got.Destination.Expired == nil || !*got.Destination.Expired || got.Destination.Fingerprint != fp {
			t.Fatalf("= %d %s", rec.Code, rec.Body.String())
		}
	})
	t.Run("gone", func(t *testing.T) {
		e := newNotifsEnv(t, "demo")
		id := e.seedRow("webpush", "iPhone", "ab12", fp, 5002, true)
		e.n.gone = map[int64]bool{5002: true}
		rec := e.do(ntfyPost(destPath(id, "/check")))
		var got checked
		decode(t, rec.Body.String(), &got)
		if rec.Code != 200 || !got.Gone || got.Destination.Fingerprint != fp || got.Destination.Expired == nil || !*got.Destination.Expired {
			t.Fatalf("= %d %s", rec.Code, rec.Body.String())
		}
	})
}

func TestCreateRefusesTheWebPushKind(t *testing.T) {
	e := newNotifsEnv(t, "demo")
	rec := e.do(destCreate("webpush", "phone", "https://push.example.test/abc"))
	wantError(t, rec.Code, rec.Body.String(), "invalid_url", rec)
	if rec.Code != 400 {
		t.Fatalf("= %d %s, want 400", rec.Code, rec.Body.String())
	}
	if rows, _ := e.store.ListDestinations(context.Background(), testEmail); len(rows) != 0 || e.n.createCount() != 0 {
		t.Fatalf("rows %d, remote creates %d, want none", len(rows), e.n.createCount())
	}
}
