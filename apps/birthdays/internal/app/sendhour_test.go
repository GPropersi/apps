package app

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
)

// Per-date send-hour override: the viewer's own set/clear endpoints, the response field and the cleanup on lost access.

func sendHourPath(id int64) string { return fmt.Sprintf("/api/birthdays/%d/send-hour", id) }

// hourOf is the viewer's send_hour on the detail response (-1 when null).
func (hn *harness) hourOf(email string, id int64) int {
	hn.t.Helper()
	b := hn.view(email, id)
	if b.SendHour == nil {
		return -1
	}
	return *b.SendHour
}

func (hn *harness) listHour(email string, id int64) int {
	hn.t.Helper()
	rec := hn.as(email, "GET", "/api/birthdays", "")
	var list struct{ Birthdays []bday }
	decode(hn.t, rec.Body.String(), &list)
	for _, b := range list.Birthdays {
		if b.ID == id {
			if b.SendHour == nil {
				return -1
			}
			return *b.SendHour
		}
	}
	hn.t.Fatalf("%s: date %d not in the list", email, id)
	return -2
}

func TestSendHourPutIsPerViewer(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice)
	hn.wantStatus(hn.as(alice, "PUT", sendHourPath(d.ID), `{"send_hour":9}`), 200, "")
	if hn.hourOf(bob, d.ID) != -1 {
		t.Fatal("alice's override leaked to the owner")
	}
	rec := hn.as(bob, "PUT", sendHourPath(d.ID), `{"send_hour":9}`)
	hn.wantStatus(rec, 200, "")
	var got struct {
		SendHour int `json:"send_hour"`
	}
	decode(t, rec.Body.String(), &got)
	if got.SendHour != 9 {
		t.Fatalf("body = %q", rec.Body.String())
	}
	for _, e := range []string{alice, bob} {
		if got := hn.hourOf(e, d.ID); got != 9 {
			t.Errorf("%s detail = %d, want 9", e, got)
		}
		if got := hn.listHour(e, d.ID); got != 9 {
			t.Errorf("%s list = %d, want 9", e, got)
		}
	}
	// Replace, and one viewer's change leaves the other's alone.
	hn.wantStatus(hn.as(bob, "PUT", sendHourPath(d.ID), `{"send_hour":0}`), 200, "")
	if hn.hourOf(bob, d.ID) != 0 || hn.hourOf(alice, d.ID) != 9 {
		t.Errorf("bob=%d alice=%d, want 0 and 9", hn.hourOf(bob, d.ID), hn.hourOf(alice, d.ID))
	}
}

func TestSendHourOwnerOverrideHiddenFromRecipient(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice)
	hn.wantStatus(hn.as(bob, "PUT", sendHourPath(d.ID), `{"send_hour":9}`), 200, "")
	if got := hn.hourOf(alice, d.ID); got != -1 {
		t.Errorf("recipient detail = %d, want null", got)
	}
	if got := hn.listHour(alice, d.ID); got != -1 {
		t.Errorf("recipient list = %d, want null", got)
	}
}

func TestSendHourDeleteClearsAndIsIdempotent(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(alice, sam)
	hn.wantStatus(hn.as(alice, "DELETE", sendHourPath(d.ID), `{}`), 204, "") // nothing stored
	hn.wantStatus(hn.as(alice, "PUT", sendHourPath(d.ID), `{"send_hour":23}`), 200, "")
	hn.wantStatus(hn.as(alice, "DELETE", sendHourPath(d.ID), `{}`), 204, "")
	if got := hn.hourOf(alice, d.ID); got != -1 {
		t.Errorf("after delete = %d, want null", got)
	}
}

func TestSendHourBadBodies(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(alice, sam)
	for _, body := range []string{`{}`, `{"send_hour":null}`, `{"send_hour":24}`, `{"send_hour":-1}`, `{"send_hour":"9"}`,
		`{"send_hour":7.5}`, `{"send_hour":true}`, `not json`, ``} {
		hn.wantStatus(hn.as(alice, "PUT", sendHourPath(d.ID), body), 400, "invalid_hour")
	}
	// An oversized body is 413 too_large, also without a Content-Length (the handler's own read cap).
	huge := `{"send_hour":9,"pad":"` + strings.Repeat("a", 5000) + `"}`
	hn.wantStatus(hn.as(alice, "PUT", sendHourPath(d.ID), huge), 413, "too_large")
	chunked := hn.do(req{method: "PUT", path: sendHourPath(d.ID), json: true, chunked: true, body: huge,
		header: map[string]string{"X-Test-Email": alice}})
	hn.wantStatus(chunked, 413, "too_large")
	if len(hn.store.sendHours) != 0 {
		t.Fatalf("a rejected body stored %+v", hn.store.sendHours)
	}
}

func TestSendHourStrangerAndBadID(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(alice, sam)
	hn.wantStatus(hn.as(carol, "PUT", sendHourPath(d.ID), `{"send_hour":9}`), 404, "not_found")
	hn.wantStatus(hn.as(carol, "DELETE", sendHourPath(d.ID), `{}`), 404, "not_found")
	hn.wantStatus(hn.as(alice, "PUT", "/api/birthdays/abc/send-hour", `{"send_hour":9}`), 404, "not_found")
	hn.wantStatus(hn.as(alice, "DELETE", "/api/birthdays/999/send-hour", `{}`), 404, "not_found")
	if len(hn.store.sendHours) != 0 {
		t.Fatalf("a stranger stored %+v", hn.store.sendHours)
	}
}

func TestSendHourPutLostAccessBetweenCheckAndTx(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice)
	hn.store.onLockShared = &lockHook{fn: func(tx *fakeStore, id int64) {
		tx.shares = slices.DeleteFunc(tx.shares, func(s fShare) bool { return s.BirthdayID == id && s.Email == alice })
	}}
	hn.wantStatus(hn.as(alice, "PUT", sendHourPath(d.ID), `{"send_hour":9}`), 404, "not_found")
	if len(hn.store.sendHours) != 0 {
		t.Fatalf("a raced PUT stored %+v", hn.store.sendHours)
	}
}

func TestSendHourRemovedWhenAccessEnds(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice, carol)
	for _, e := range []string{alice, carol, bob} {
		hn.wantStatus(hn.as(e, "PUT", sendHourPath(d.ID), `{"send_hour":9}`), 200, "")
	}
	// Unshare by the owner drops alice's row only.
	hn.wantStatus(hn.as(bob, "DELETE", fmt.Sprintf("/api/birthdays/%d/shares", d.ID), `{"email":"`+alice+`"}`), 204, "")
	if len(hn.store.sendHours) != 2 || hn.store.sendHourOf(hn.uid(alice), d.ID).Valid {
		t.Fatalf("after unshare: %+v", hn.store.sendHours)
	}
	// Recipient self-removal drops carol's row.
	hn.wantStatus(hn.as(carol, "DELETE", fmt.Sprintf("/api/birthdays/%d", d.ID), `{}`), 204, "")
	if len(hn.store.sendHours) != 1 || !hn.store.sendHourOf(hn.uid(bob), d.ID).Valid {
		t.Fatalf("after self-removal: %+v", hn.store.sendHours)
	}
	// A re-share starts with no override.
	hn.share(bob, d.ID, alice)
	if got := hn.hourOf(alice, d.ID); got != -1 {
		t.Errorf("after re-share = %d, want null", got)
	}
}

func TestSendHourInjectedFailures(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice)
	hn.store.failUpsertSendHour = errBoom
	hn.wantStatus(hn.as(alice, "PUT", sendHourPath(d.ID), `{"send_hour":9}`), 500, "internal")
	hn.store.failUpsertSendHour = nil
	hn.store.failDeleteSendHour = errBoom
	hn.wantStatus(hn.as(alice, "DELETE", sendHourPath(d.ID), `{}`), 500, "internal")
	hn.store.failDeleteSendHour = nil
	hn.wantStatus(hn.as(alice, "PUT", sendHourPath(d.ID), `{"send_hour":9}`), 200, "")
	hn.store.failDeleteRecipientRouting = errBoom
	hn.wantStatus(hn.as(bob, "DELETE", fmt.Sprintf("/api/birthdays/%d/shares", d.ID), `{"email":"`+alice+`"}`), 500, "internal")
	hn.store.failDeleteRecipientRouting = nil
	// The failed unshare rolled back: the share and the override both remain.
	if got := hn.hourOf(alice, d.ID); got != 9 {
		t.Errorf("after a failed unshare alice's override = %d, want 9", got)
	}
}

// A DELETE racing the date's removal is a 404 (an unshare alone leaves a harmless 204 no-op: the clear has no row).
func TestSendHourDeleteDateGoneBetweenCheckAndTx(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice)
	hn.store.onLockShared = &lockHook{fn: func(tx *fakeStore, id int64) {
		tx.birthdays = slices.DeleteFunc(tx.birthdays, func(b fBirthday) bool { return b.ID == id })
	}}
	hn.wantStatus(hn.as(alice, "DELETE", sendHourPath(d.ID), `{}`), 404, "not_found")
}

func (hn *harness) ownedCount(email string) int {
	n, _ := hn.store.CountOwnedBirthdays(context.Background(), hn.uid(email))
	return int(n)
}

func TestCreateWithSendHour(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(alice, `{"name":"Sam","month":11,"day":21,"send_hour":21}`)
	if d.SendHour == nil || *d.SendHour != 21 {
		t.Fatalf("create send_hour = %v, want 21", d.SendHour)
	}
	if got := hn.store.sendHourOf(hn.uid(alice), d.ID); !got.Valid || got.Int16 != 21 {
		t.Errorf("stored hour = %+v, want 21", got)
	}
	if got := hn.hourOf(alice, d.ID); got != 21 {
		t.Errorf("detail hour = %d, want 21", got)
	}
	if got := hn.listHour(alice, d.ID); got != 21 {
		t.Errorf("list hour = %d, want 21", got)
	}
}

func TestCreateWithBoundarySendHour(t *testing.T) {
	for _, h := range []int{0, 23} {
		hn := newHarness(t)
		d := hn.create(alice, fmt.Sprintf(`{"name":"Sam","month":11,"day":21,"send_hour":%d}`, h))
		if d.SendHour == nil || *d.SendHour != h {
			t.Fatalf("create send_hour = %v, want %d", d.SendHour, h)
		}
		if got := hn.store.sendHourOf(hn.uid(alice), d.ID); !got.Valid || int(got.Int16) != h {
			t.Errorf("stored hour = %+v, want %d", got, h)
		}
	}
}

func TestCreateWithoutSendHourStoresNoRow(t *testing.T) {
	for _, body := range []string{`{"name":"Sam","month":11,"day":21}`, `{"name":"Sam","month":11,"day":21,"send_hour":null}`} {
		hn := newHarness(t)
		d := hn.create(alice, body)
		if d.SendHour != nil || len(hn.store.sendHours) != 0 {
			t.Errorf("%s: send_hour = %v rows = %d, want null and none", body, d.SendHour, len(hn.store.sendHours))
		}
	}
}

func TestCreateBadSendHour(t *testing.T) {
	for _, v := range []string{`24`, `-1`, `7.5`, `"9"`, `true`} {
		hn := newHarness(t)
		hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", `{"name":"Sam","month":11,"day":21,"send_hour":`+v+`}`), 400, "invalid_hour")
		if hn.ownedCount(alice) != 0 {
			t.Errorf("send_hour %s created a date", v)
		}
	}
}

func TestCreateSendHourFailureRollsBack(t *testing.T) {
	hn := newHarness(t)
	hn.store.failUpsertSendHour = errBoom
	hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", `{"name":"Sam","month":11,"day":21,"send_hour":21}`), 500, "internal")
	if hn.ownedCount(alice) != 0 || len(hn.store.sendHours) != 0 {
		t.Errorf("owned = %d rows = %d, want none", hn.ownedCount(alice), len(hn.store.sendHours))
	}
}

func TestCreateSendHourWithRemindersOffStillStoresIt(t *testing.T) {
	for _, extra := range []string{`"remind":false`, `"offsets":[]`} {
		hn := newHarness(t)
		d := hn.create(alice, `{"name":"Sam","month":11,"day":21,"send_hour":21,`+extra+`}`)
		if d.SendHour == nil || *d.SendHour != 21 || !hn.store.sendHourOf(hn.uid(alice), d.ID).Valid {
			t.Errorf("%s: send_hour = %v, want 21 stored", extra, d.SendHour)
		}
	}
}

func TestCreateEarlierValidationWinsOverBadSendHour(t *testing.T) {
	hn := newHarness(t)
	hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", `{"name":"","month":11,"day":21,"send_hour":24}`), 400, "invalid_name")
}

func TestPutBirthdayIgnoresSendHour(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(alice, sam)
	path := fmt.Sprintf("/api/birthdays/%d", d.ID)
	hn.wantStatus(hn.as(alice, "PUT", path, `{"name":"Sam","month":11,"day":21,"year":1990,"send_hour":3}`), 200, "")
	if hn.store.sendHourOf(hn.uid(alice), d.ID).Valid {
		t.Fatal("PUT created an hour row")
	}
	hn.wantStatus(hn.as(alice, "PUT", sendHourPath(d.ID), `{"send_hour":6}`), 200, "")
	hn.wantStatus(hn.as(alice, "PUT", path, `{"name":"Sam","month":11,"day":21,"year":1990,"send_hour":3}`), 200, "")
	if got := hn.store.sendHourOf(hn.uid(alice), d.ID); got.Int16 != 6 {
		t.Errorf("stored hour = %d, want 6", got.Int16)
	}
}

func TestSendHourOnEveryDateResponse(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(alice, sam)
	if d.SendHour != nil {
		t.Fatalf("create send_hour = %v, want null", *d.SendHour)
	}
	hn.wantStatus(hn.as(alice, "PUT", sendHourPath(d.ID), `{"send_hour":6}`), 200, "")
	rec := hn.as(alice, "PUT", fmt.Sprintf("/api/birthdays/%d", d.ID), `{"name":"Sam R","month":11,"day":21,"year":1990}`)
	hn.wantStatus(rec, 200, "")
	var put bday
	decode(t, rec.Body.String(), &put)
	if put.SendHour == nil || *put.SendHour != 6 {
		t.Errorf("PUT send_hour = %v, want 6", put.SendHour)
	}
	rec = hn.refile(alice, d.ID, kindBirthdayID)
	hn.wantStatus(rec, 200, "")
	var kc struct {
		Birthday bday `json:"birthday"`
	}
	decode(t, rec.Body.String(), &kc)
	if kc.Birthday.SendHour == nil || *kc.Birthday.SendHour != 6 {
		t.Errorf("kind change send_hour = %v, want 6", kc.Birthday.SendHour)
	}
	// A viewer with no override sees null in the PUT response of the same shape: the recipient's kind change.
	hn.share(alice, d.ID, bob)
	hn.wantStatus(hn.as(bob, "GET", "/api/me", ""), 200, "")
	rec = hn.refile(bob, d.ID, kindBirthdayID)
	hn.wantStatus(rec, 200, "")
	var rk struct {
		Birthday bday `json:"birthday"`
	}
	decode(t, rec.Body.String(), &rk)
	if rk.Birthday.SendHour != nil {
		t.Errorf("recipient kind change send_hour = %d, want null", *rk.Birthday.SendHour)
	}
}
