package app

import (
	"fmt"
	"testing"
)

// The retired share and member-suggestion paths are no longer routes: signed in they answer the ordinary 404.
func TestRetiredRoutesAre404(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	paths := []string{fmt.Sprintf("/api/birthdays/%d/shares", b.ID), "/api/members?q=ab&birthday=1", "/api/members"}
	for _, p := range paths {
		for _, m := range []string{"GET", "POST", "DELETE"} {
			hn.wantStatus(hn.as(alice, m, p, `{}`), 404, "not_found")
		}
	}
}

func TestRetiredRoutesAre401WhenSignedOut(t *testing.T) {
	hn := newHarness(t)
	for _, p := range []string{"/api/birthdays/1/shares", "/api/members?q=ab&birthday=1", "/api/members"} {
		for _, m := range []string{"GET", "POST", "DELETE"} {
			hn.wantStatus(hn.do(req{method: m, path: p, noAuth: true, json: true, body: `{}`}), 401, "")
		}
	}
}

func TestRecipientRoutesStillWork(t *testing.T) {
	hn := newHarness(t)
	hn.create(alice, sam)
	hn.wantStatus(hn.as(alice, "GET", "/api/members/recipients?q=ab", ""), 200, "")
}

func TestDetailHasNoSharesKey(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	if _, has := hn.rawDetail(alice, b.ID)["shares"]; has {
		t.Errorf("the detail still carries a shares key")
	}
}

func TestNonOwnerDeleteIs404AndDeletesNothing(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.addGift(alice, b.ID, "a-idea", true)
	path := fmt.Sprintf("/api/birthdays/%d", b.ID)
	hn.wantStatus(hn.as(bob, "DELETE", path, `{}`), 404, "not_found")
	hn.wantStatus(hn.as(carol, "DELETE", path, `{}`), 404, "not_found")
	if len(hn.store.gifts) != 1 {
		t.Fatalf("a refused delete changed data: gifts %d", len(hn.store.gifts))
	}
	if _, code := hn.detail(alice, b.ID); code != 200 {
		t.Fatalf("the owner lost the date (%d)", code)
	}
	hn.wantStatus(hn.as(alice, "DELETE", path, `{}`), 204, "")
	if _, code := hn.detail(alice, b.ID); code != 404 || len(hn.store.gifts) != 0 {
		t.Fatal("an owner delete left the date or its gifts")
	}
}
