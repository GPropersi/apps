package app

import (
	"fmt"
	"testing"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// After the reminder job staled an unwired webpush row (id 41, see TestSendUnwiredWebPushChain), Check again with the
// hub now reporting it deliverable clears the expiry and sends nothing.
func TestCheckClearsUnwiredWebPush(t *testing.T) {
	hn := newHarness(t)
	d := hn.addDest(alice, "webhook", webhookURL)
	row := &hn.store.dests[0]
	row.Kind, row.NotifsID, row.Stale, row.Fingerprint = "webpush", 41, true, "0123456789abcdef0123456789abcdef"
	hn.notifs.state = map[int64]platform.DestinationState{41: platform.DestDeliverable}
	rec := hn.as(alice, "POST", fmt.Sprintf("/api/notify/destinations/%d/check", d.Destination.ID), `{}`)
	if rec.Code != 200 {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	if hn.store.dests[0].Stale {
		t.Fatal("the row is still stale")
	}
	if len(hn.notifs.sends) != 0 {
		t.Fatalf("sends = %d, want none", len(hn.notifs.sends))
	}
}
