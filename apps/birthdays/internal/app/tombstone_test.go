package app

import (
	"fmt"
	"strings"
	"testing"
)

// The retired share and member-suggestion routes answer 410 gone for every method and body, never 403/413/415.
func TestRetiredRoutesAnswerGone(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	paths := []string{fmt.Sprintf("/api/birthdays/%d/shares", b.ID), "/api/birthdays/999/shares", "/api/members?q=ab&birthday=1", "/api/members"}
	variants := map[string]req{
		"no content type": {body: `{"email":"x@example.test"}`},
		"json":            {body: `{}`, json: true},
		"20 KiB body":     {body: `{"x":"` + strings.Repeat("p", 20*1024) + `"}`, json: true},
		"cross-site":      {body: `{}`, json: true, header: map[string]string{"Sec-Fetch-Site": "cross-site"}},
		"chunked body":    {body: `{"x":"` + strings.Repeat("p", 20*1024) + `"}`, json: true, chunked: true},
		"foreign origin":  {body: `{}`, json: true, header: map[string]string{"Origin": "https://evil.example"}},
	}
	for _, p := range paths {
		for _, m := range []string{"GET", "HEAD", "OPTIONS", "POST", "PUT", "DELETE", "PATCH"} {
			for name, v := range variants {
				v.method, v.path = m, p
				rec := hn.do(v)
				hn.wantStatus(rec, 410, "gone")
				if got := rec.Header().Get("Cache-Control"); got == "" {
					t.Errorf("%s %s (%s): no Cache-Control on the tombstone", m, p, name)
				}
			}
		}
	}
	// A stranger and a non-owner get the same answer: the tombstone reveals nothing about the date.
	hn.wantStatus(hn.as(carol, "POST", paths[0], `{"email":"x@example.test"}`), 410, "gone")
	if len(hn.store.shares) != 0 {
		t.Fatalf("a tombstone call changed shares: %v", hn.store.shares)
	}
}

func TestRetiredRoutesAre401WhenSignedOut(t *testing.T) {
	hn := newHarness(t)
	for _, p := range []string{"/api/birthdays/1/shares", "/api/members?q=ab&birthday=1"} {
		for _, m := range []string{"GET", "POST", "PUT", "DELETE", "PATCH"} {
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
	hn.share(b.ID, bob)
	for _, who := range []string{alice, bob} {
		if _, has := hn.rawDetail(who, b.ID)["shares"]; has {
			t.Errorf("%s: the detail still carries a shares key", who)
		}
	}
}

func TestNonOwnerDeleteIs403AndDeletesNothing(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.share(b.ID, bob)
	hn.addGift(bob, b.ID, "b-idea", true)
	path := fmt.Sprintf("/api/birthdays/%d", b.ID)
	hn.wantStatus(hn.as(bob, "DELETE", path, `{}`), 403, "not_owner")
	hn.wantStatus(hn.as(carol, "DELETE", path, `{}`), 404, "not_found")
	if len(hn.store.shares) != 1 || len(hn.store.gifts) != 1 {
		t.Fatalf("a refused delete changed data: shares %d gifts %d", len(hn.store.shares), len(hn.store.gifts))
	}
	if _, code := hn.detail(alice, b.ID); code != 200 {
		t.Fatalf("the owner lost the date (%d)", code)
	}
	if _, code := hn.detail(bob, b.ID); code != 200 {
		t.Fatalf("the recipient lost access (%d)", code)
	}
	hn.wantStatus(hn.as(alice, "DELETE", path, `{}`), 204, "")
	if _, code := hn.detail(bob, b.ID); code != 404 || len(hn.store.shares) != 0 {
		t.Fatal("an owner delete left the date or its shares")
	}
}
