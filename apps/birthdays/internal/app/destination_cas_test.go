package app

import (
	"fmt"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// Compare-and-set on destinations.notifs_id: every stale write and delete made with an outdated notifs id changes
// nothing, and the handlers answer from a re-read by id (gone, changed, unchanged, or a failed re-read).

const casNewNotifsID = 777

// casCase is one caller of SetOwnDestinationStale/DeleteOwnDestination that re-reads after a zero-row result.
type casCase struct {
	name    string
	method  string
	path    func(id int64) string
	arm     func(hn *harness) // prepares notifs so the caller reaches its write
	hook    func(hn *harness, fn func())
	goneAns [2]any // status, code ("" = no error body)
	// wantStale is the stale flag the untouched row must still have.
	wantStale bool
}

func casCases() []casCase {
	unavailable := nerr(422, platform.MsgNoPersonalDst)
	checkPath := func(id int64) string { return fmt.Sprintf("/api/notify/destinations/%d/check", id) }
	return []casCase{
		{
			name: "remove", method: "DELETE",
			path:    func(id int64) string { return fmt.Sprintf("/api/notify/destinations/%d", id) },
			arm:     func(hn *harness) {},
			hook:    func(hn *harness, fn func()) { hn.notifs.onDelete = fn },
			goneAns: [2]any{200, ""},
		},
		{
			name: "check gone-delete", method: "POST", path: checkPath,
			arm: func(hn *harness) {
				hn.store.dests[0].Stale = true
				hn.notifs.state = map[int64]platform.DestinationState{} // absent: gone
			},
			hook:      func(hn *harness, fn func()) { hn.notifs.onLookup = fn },
			goneAns:   [2]any{404, "not_found"},
			wantStale: true,
		},
		{
			name: "check clear-stale", method: "POST", path: checkPath,
			arm: func(hn *harness) {
				hn.store.dests[0].Stale = true
				hn.notifs.state = map[int64]platform.DestinationState{901: platform.DestDeliverable}
			},
			hook:      func(hn *harness, fn func()) { hn.notifs.onLookup = fn },
			goneAns:   [2]any{404, "not_found"},
			wantStale: true,
		},
		{
			name: "test gone-delete", method: "POST", path: destTestPath,
			arm: func(hn *harness) {
				hn.notifs.sendErrs = []error{unavailable}
				hn.notifs.state = map[int64]platform.DestinationState{}
			},
			hook:    func(hn *harness, fn func()) { hn.notifs.onLookup = fn },
			goneAns: [2]any{404, "not_found"},
		},
		{
			name: "test stale", method: "POST", path: destTestPath,
			arm: func(hn *harness) {
				hn.notifs.sendErrs = []error{unavailable}
				hn.notifs.state = map[int64]platform.DestinationState{901: platform.DestUndeliverable}
			},
			hook:    func(hn *harness, fn func()) { hn.notifs.onLookup = fn },
			goneAns: [2]any{404, "not_found"},
		},
	}
}

// casHarness is a harness holding one webhook destination (local id d, notifs id 901) for alice.
func casHarness(t *testing.T, c casCase) (*harness, int64) {
	t.Helper()
	hn := newHarness(t)
	d := hn.addDest(alice, "webhook", webhookURL)
	c.arm(hn)
	return hn, d.Destination.ID
}

func (hn *harness) wantNoLeak(id int64, line string) {
	hn.t.Helper()
	logs := hn.logs.String()
	if !strings.Contains(logs, line) || !strings.Contains(logs, fmt.Sprintf("destination_id=%d", id)) {
		hn.t.Fatalf("logs lack %q with the destination id:\n%s", line, logs)
	}
	for _, secret := range []string{"Family", "xyz", "hooks.example.test"} {
		if strings.Contains(logs, secret) {
			hn.t.Fatalf("logs leak %q:\n%s", secret, logs)
		}
	}
}

func TestDestinationCASReplacedBetweenReadAndWrite(t *testing.T) {
	for _, c := range casCases() {
		t.Run(c.name, func(t *testing.T) {
			hn, id := casHarness(t, c)
			c.hook(hn, func() { hn.store.rewriteNotifsID(id, casNewNotifsID) })
			hn.wantStatus(hn.as(alice, c.method, c.path(id), `{}`), 409, "destination_changed")
			if len(hn.store.dests) != 1 || hn.store.dests[0].NotifsID != casNewNotifsID || hn.store.dests[0].Stale != c.wantStale {
				t.Fatalf("row touched: %+v", hn.store.dests)
			}
			if c.name == "remove" {
				hn.wantNoLeak(id, "destination changed during remove")
			}
		})
	}
}

func TestDestinationCASRowDeletedBetweenReadAndWrite(t *testing.T) {
	for _, c := range casCases() {
		t.Run(c.name, func(t *testing.T) {
			hn, id := casHarness(t, c)
			fired := false
			c.hook(hn, func() { fired = true; hn.store.dests = nil })
			rec := hn.as(alice, c.method, c.path(id), `{}`)
			if !fired || len(hn.store.dests) != 0 {
				t.Fatalf("hook fired = %v, rows = %+v, want fired and no rows", fired, hn.store.dests)
			}
			if code, _ := c.goneAns[0].(int); code == 200 {
				hn.wantStatus(rec, 200, "")
				if !strings.Contains(rec.Body.String(), `"settings"`) {
					t.Fatalf("remove body = %s", rec.Body.String())
				}
			} else {
				hn.wantStatus(rec, code, c.goneAns[1].(string))
			}
		})
	}
}

func TestDestinationCASSameNotifsIDZeroRowsFailsClosed(t *testing.T) {
	for _, c := range casCases() {
		t.Run(c.name, func(t *testing.T) {
			hn, id := casHarness(t, c)
			hn.store.sameIDZero = &sameIDZeroKnob{}
			hn.wantStatus(hn.as(alice, c.method, c.path(id), `{}`), 500, "internal")
			if len(hn.store.dests) != 1 || hn.store.dests[0].NotifsID != 901 || hn.store.dests[0].Stale != c.wantStale {
				t.Fatalf("row touched: %+v", hn.store.dests)
			}
			hn.wantNoLeak(id, "destination cas zero rows, row unchanged")
			if strings.Contains(hn.logs.String(), "destination cas reread failed") {
				t.Fatal("the zero-rows case logged the reread-failed step")
			}
		})
	}
}

func TestDestinationCASRereadFailureFailsClosed(t *testing.T) {
	for _, c := range casCases() {
		t.Run(c.name, func(t *testing.T) {
			hn, id := casHarness(t, c)
			hn.store.sameIDZero = &sameIDZeroKnob{}
			hn.store.getDestErr = &oneShot{}
			hn.wantStatus(hn.as(alice, c.method, c.path(id), `{}`), 500, "internal")
			if len(hn.store.dests) != 1 || hn.store.dests[0].NotifsID != 901 || hn.store.dests[0].Stale != c.wantStale {
				t.Fatalf("row touched: %+v", hn.store.dests)
			}
			hn.wantNoLeak(id, "destination cas reread failed")
			if strings.Contains(hn.logs.String(), "destination cas zero rows, row unchanged") {
				t.Fatal("the reread failure logged the zero-rows step")
			}
			if !hn.store.getDestErr.fired.Load() {
				t.Fatal("the reread error knob was never consumed")
			}
		})
	}
}

// The reminder job has no re-read: a replace between its lookup and its write makes the write a no-op.
func TestJobStaleAndDeleteAreCompareAndSet(t *testing.T) {
	// arm mirrors the jobs_test.go cases "undeliverable, no survivors" (stale) and "gone and no ntfy" (delete).
	arm := func(t *testing.T, stale, rewrite bool) (*sendFx, *bool) {
		f := newSendFx(t)
		fired := new(bool)
		if stale {
			f.addKindDest(501, "discord")
			f.n.sendResults = []error{errNoPersonalDst, nil}
			f.n.state = map[int64]platform.DestinationState{501: platform.DestUndeliverable}
		} else {
			f.setNtfy(false)
			f.addKindDest(501, "discord")
			f.n.sendResults = []error{errNoPersonalDst} // no state entry: gone
		}
		if rewrite {
			f.n.onLookup = func() { *fired = true; f.store.rewriteNotifsID(f.store.dests[0].ID, casNewNotifsID) }
		}
		return f, fired
	}
	t.Run("stale", func(t *testing.T) {
		f, fired := arm(t, true, true)
		_ = f.run()
		if !*fired || len(f.store.dests) != 1 || f.store.dests[0].NotifsID != casNewNotifsID || f.store.dests[0].Stale {
			t.Fatalf("fired = %v, the job staled a replaced row: %+v", *fired, f.store.dests)
		}
	})
	t.Run("stale positive control", func(t *testing.T) {
		f, _ := arm(t, true, false)
		f.mustRun()
		if len(f.store.dests) != 1 || !f.store.dests[0].Stale {
			t.Fatalf("without the rewrite the job must stale the row: %+v", f.store.dests)
		}
	})
	t.Run("gone-delete", func(t *testing.T) {
		f, fired := arm(t, false, true)
		_ = f.run()
		if !*fired || len(f.store.dests) != 1 || f.store.dests[0].NotifsID != casNewNotifsID {
			t.Fatalf("fired = %v, the job deleted a replaced row: %+v", *fired, f.store.dests)
		}
	})
	t.Run("gone-delete positive control", func(t *testing.T) {
		f, _ := arm(t, false, false)
		f.mustRun()
		if len(f.store.dests) != 0 {
			t.Fatalf("without the rewrite the job must delete the row: %+v", f.store.dests)
		}
	})
}
