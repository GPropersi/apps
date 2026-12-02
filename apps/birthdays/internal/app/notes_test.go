package app

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
)

// Date notes: the per-viewer note endpoints, the detail's section gating and the cleanup on lost access.

type noteT struct {
	Text        string `json:"text"`
	Shared      bool   `json:"shared"`
	AuthorEmail string `json:"author_email"`
	Mine        bool   `json:"mine"`
	UpdatedAt   string `json:"updated_at"`
}

func notePath(id int64) string { return fmt.Sprintf("/api/birthdays/%d/note", id) }

func (hn *harness) putNote(email string, id int64, body string) noteT {
	hn.t.Helper()
	rec := hn.as(email, "PUT", notePath(id), body)
	hn.wantStatus(rec, 200, "")
	var n noteT
	decode(hn.t, rec.Body.String(), &n)
	return n
}

// rawDetail decodes the detail body to a key map so an absent key differs from an empty one.
func (hn *harness) rawDetail(email string, id int64) map[string]json.RawMessage {
	hn.t.Helper()
	rec := hn.as(email, "GET", fmt.Sprintf("/api/birthdays/%d", id), "")
	hn.wantStatus(rec, 200, "")
	var m map[string]json.RawMessage
	decode(hn.t, rec.Body.String(), &m)
	return m
}

func (hn *harness) notesOf(email string, id int64) []noteT {
	hn.t.Helper()
	raw, ok := hn.rawDetail(email, id)["notes"]
	if !ok {
		hn.t.Fatalf("%s: detail has no notes key", email)
	}
	var out []noteT
	decode(hn.t, string(raw), &out)
	return out
}

func noteTexts(ns []noteT) []string {
	out := []string{}
	for _, n := range ns {
		out = append(out, n.Text)
	}
	return out
}

func TestNotePutCreatesReplacesAndKeepsShared(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	n := hn.putNote(alice, b.ID, `{"text":"  first  "}`)
	if n.Text != "first" || n.Shared || !n.Mine || n.AuthorEmail != alice || n.UpdatedAt == "" {
		t.Fatalf("create = %+v", n)
	}
	if n := hn.putNote(alice, b.ID, `{"text":"second","shared":true}`); n.Text != "second" || !n.Shared {
		t.Fatalf("share = %+v", n)
	}
	if n := hn.putNote(alice, b.ID, `{"text":"third"}`); !n.Shared {
		t.Fatalf("absent shared must keep the stored value: %+v", n)
	}
	if n := hn.putNote(alice, b.ID, `{"text":"fourth","shared":null}`); !n.Shared {
		t.Fatalf("null shared must keep the stored value: %+v", n)
	}
	if n := hn.putNote(alice, b.ID, `{"text":"fifth","shared":false}`); n.Shared {
		t.Fatalf("shared false: %+v", n)
	}
	if len(hn.store.notes) != 1 {
		t.Fatalf("%d note rows, want exactly one per (date, author)", len(hn.store.notes))
	}
	// A new note without shared (or null) is private.
	c := hn.create(alice, sam)
	if n := hn.putNote(alice, c.ID, `{"text":"x","shared":null}`); n.Shared {
		t.Fatalf("create with null shared = %+v", n)
	}
}

func TestNoteValidation(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	path := notePath(b.ID)
	nul, _ := json.Marshal(map[string]string{"text": "a\u0000b"})
	for _, body := range []string{`{"text":""}`, `{"text":"   "}`, `{"text":"` + strings.Repeat("a", 1001) + `"}`, string(nul),
		`{}`, `{"text":5}`, `{"text":null}`, `nope`, ``, `[]`} {
		hn.wantStatus(hn.as(alice, "PUT", path, body), 400, "invalid_text")
	}
	hn.wantStatus(hn.as(alice, "PUT", path, `{"text":"x","shared":"yes"}`), 400, "invalid_shared")
	hn.wantStatus(hn.as(alice, "PUT", path, `{"text":5,"shared":"yes"}`), 400, "invalid_text")   // first in document order
	hn.wantStatus(hn.as(alice, "PUT", path, `{"shared":"yes","text":5}`), 400, "invalid_shared") // first in document order
	hn.wantStatus(hn.as(alice, "PUT", path, `{"text":"","shared":true}`), 400, "invalid_text")
	// An oversized body is 413 too_large, also without a Content-Length (the handler's own read cap).
	hn.wantStatus(hn.as(alice, "PUT", path, `{"text":"`+strings.Repeat("a", 5000)+`"}`), 413, "too_large")
	chunked := hn.do(req{method: "PUT", path: path, json: true, chunked: true, body: `{"text":"` + strings.Repeat("a", 5000) + `"}`,
		header: map[string]string{"X-Test-Email": alice}})
	hn.wantStatus(chunked, 413, "too_large")
	if len(hn.store.notes) != 0 {
		t.Fatal("a rejected PUT stored a note")
	}
	// Exactly 1000 four-byte runes fit under the 4 KiB cap and are stored whole.
	long := strings.Repeat("\U0001F600", 1000)
	if n := hn.putNote(alice, b.ID, `{"text":"`+long+`"}`); n.Text != long {
		t.Fatal("a 1000-rune note was altered")
	}
	hn.wantStatus(hn.as(alice, "PUT", path, `{"text":"`+strings.Repeat("\U0001F600", 1001)+`"}`), 400, "invalid_text")
}

func TestNoteVisibilityAndAuthorOnlyWrites(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.share(alice, b.ID, bob)
	hn.share(alice, b.ID, carol)
	hn.putNote(alice, b.ID, `{"text":"a-private"}`)
	hn.putNote(bob, b.ID, `{"text":"b-shared","shared":true}`)
	hn.putNote(carol, b.ID, `{"text":"c-private"}`)
	for who, want := range map[string][]string{
		alice: {"a-private", "b-shared"},
		bob:   {"b-shared"},
		carol: {"c-private", "b-shared"}, // own note first
	} {
		ns := hn.notesOf(who, b.ID)
		if got := noteTexts(ns); !slices.Equal(got, want) {
			t.Errorf("%s sees %v, want %v", who, got, want)
		}
		for _, n := range ns {
			if n.Mine != (n.AuthorEmail == who) {
				t.Errorf("%s: note %q mine=%t author=%s", who, n.Text, n.Mine, n.AuthorEmail)
			}
		}
	}
	// DELETE touches only the caller's note; with none it is a 204 no-op.
	hn.wantStatus(hn.as(bob, "DELETE", notePath(b.ID), `{}`), 204, "")
	hn.wantStatus(hn.as(bob, "DELETE", notePath(b.ID), `{}`), 204, "")
	if len(hn.store.notes) != 2 {
		t.Fatalf("%d notes remain, want alice's and carol's", len(hn.store.notes))
	}
	if got := noteTexts(hn.notesOf(alice, b.ID)); !slices.Equal(got, []string{"a-private"}) {
		t.Fatalf("alice sees %v", got)
	}
}

func TestDetailNotesOrderOwnFirstThenByAuthorEmail(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(bob, sam)
	hn.share(bob, b.ID, alice)
	hn.share(bob, b.ID, carol)
	// Creation order carol, bob; the author emails sort bob < carol, and alice (the viewer) is first regardless.
	hn.putNote(carol, b.ID, `{"text":"c","shared":true}`)
	hn.putNote(bob, b.ID, `{"text":"b","shared":true}`)
	hn.putNote(alice, b.ID, `{"text":"a"}`)
	if got := noteTexts(hn.notesOf(alice, b.ID)); !slices.Equal(got, []string{"a", "b", "c"}) {
		t.Fatalf("alice sees %v", got)
	}
	if got := noteTexts(hn.notesOf(carol, b.ID)); !slices.Equal(got, []string{"c", "b"}) {
		t.Fatalf("carol sees %v", got)
	}
}

func TestHiddenSectionsKeepDataAndStillAcceptWrites(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam) // a Birthday date
	hn.addGift(alice, b.ID, "socks", false)
	hn.putNote(alice, b.ID, `{"text":"keep me"}`)

	hn.patchKind(alice, kindBirthdayID, `{"gift_ideas":false,"notes":false}`)
	m := hn.rawDetail(alice, b.ID)
	if got := string(m["gifts"]); got != "[]" {
		t.Fatalf("gifts with the toggle off = %s, want []", got)
	}
	if _, ok := m["notes"]; ok {
		t.Fatal("notes key present with the Notes toggle off")
	}
	// Writes to a hidden section are still accepted and stored.
	hn.wantStatus(hn.as(alice, "POST", fmt.Sprintf("/api/birthdays/%d/gifts", b.ID), `{"text":"scarf"}`), 201, "")
	hn.putNote(alice, b.ID, `{"text":"still stored"}`)

	hn.patchKind(alice, kindBirthdayID, `{"gift_ideas":true,"notes":true}`)
	d, _ := hn.detail(alice, b.ID)
	if !slices.Equal(giftTexts(d), []string{"scarf", "socks"}) {
		t.Fatalf("gifts after re-enabling = %v", giftTexts(d))
	}
	if got := noteTexts(hn.notesOf(alice, b.ID)); !slices.Equal(got, []string{"still stored"}) {
		t.Fatalf("notes after re-enabling = %v", got)
	}
	// The key is present (empty) when the toggle is on and nothing is stored.
	c := hn.create(alice, sam)
	if m := hn.rawDetail(alice, c.ID); string(m["notes"]) != "[]" || string(m["gifts"]) != "[]" {
		t.Fatalf("empty sections = %s / %s", m["notes"], m["gifts"])
	}
}

func TestHiddenNotesFollowRefile(t *testing.T) {
	hn := newHarness(t)
	quiet := hn.mkKind(alice, "Quiet", 0)
	hn.patchKind(alice, quiet.ID, `{"notes":false}`)
	b := hn.create(alice, sam)
	hn.putNote(alice, b.ID, `{"text":"n"}`)
	hn.wantStatus(hn.refile(alice, b.ID, quiet.ID), 200, "")
	if _, ok := hn.rawDetail(alice, b.ID)["notes"]; ok {
		t.Fatal("notes shown on a kind with Notes off")
	}
	hn.wantStatus(hn.refile(alice, b.ID, kindAnniversaryID), 200, "")
	if got := noteTexts(hn.notesOf(alice, b.ID)); !slices.Equal(got, []string{"n"}) {
		t.Fatalf("notes after re-filing = %v", got)
	}
}

func TestSectionsFollowEachViewersOwnToggles(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.share(alice, b.ID, bob)
	hn.wantStatus(hn.as(bob, "GET", "/api/me", ""), 200, "")
	hn.addGift(alice, b.ID, "g", true)
	hn.putNote(alice, b.ID, `{"text":"n","shared":true}`)
	hn.patchKind(alice, kindBirthdayID, `{"gift_ideas":false,"notes":false}`)
	if m := hn.rawDetail(alice, b.ID); string(m["gifts"]) != "[]" || m["notes"] != nil {
		t.Fatal("the owner's toggles did not hide her sections")
	}
	d, _ := hn.detail(bob, b.ID)
	if !slices.Equal(giftTexts(d), []string{"g"}) {
		t.Fatalf("the owner's toggle hid the recipient's gifts: %v", giftTexts(d))
	}
	if got := noteTexts(hn.notesOf(bob, b.ID)); !slices.Equal(got, []string{"n"}) {
		t.Fatalf("the owner's toggle hid the recipient's notes: %v", got)
	}
}

func TestNoteCleanupOnUnshareAndSelfRemove(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.share(alice, b.ID, bob)
	hn.putNote(alice, b.ID, `{"text":"owner"}`)
	hn.putNote(bob, b.ID, `{"text":"bob","shared":true}`)
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/birthdays/%d/shares", b.ID), `{"email":"bob@example.test"}`), 204, "")
	if len(hn.store.notes) != 1 || hn.store.notes[0].AuthorID != hn.uid(alice) {
		t.Fatalf("unshare left %+v", hn.store.notes)
	}
	hn.wantStatus(hn.as(bob, "PUT", notePath(b.ID), `{"text":"again"}`), 404, "not_found")
	hn.share(alice, b.ID, bob) // re-sharing starts clean
	if got := noteTexts(hn.notesOf(bob, b.ID)); len(got) != 0 {
		t.Fatalf("a re-shared recipient sees %v", got)
	}
	hn.putNote(bob, b.ID, `{"text":"bob2"}`)
	hn.wantStatus(hn.as(bob, "DELETE", fmt.Sprintf("/api/birthdays/%d", b.ID), `{}`), 204, "")
	if len(hn.store.notes) != 1 {
		t.Fatalf("self-remove left %+v", hn.store.notes)
	}
	// An owner delete cascades.
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/birthdays/%d", b.ID), `{}`), 204, "")
	if len(hn.store.notes) != 0 {
		t.Fatalf("owner delete left %+v", hn.store.notes)
	}
}

func TestNoteCleanupIsOneTransaction(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.share(alice, b.ID, bob)
	hn.addGift(bob, b.ID, "b-idea", true)
	hn.putNote(bob, b.ID, `{"text":"bob"}`)
	hn.store.failSharedNotes = errBoom
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/birthdays/%d/shares", b.ID), `{"email":"bob@example.test"}`), 500, "internal")
	if len(hn.store.shares) != 1 || len(hn.store.gifts) != 1 || len(hn.store.notes) != 1 {
		t.Fatalf("a failed unshare was partly kept: shares %d gifts %d notes %d", len(hn.store.shares), len(hn.store.gifts), len(hn.store.notes))
	}
	hn.wantStatus(hn.as(bob, "DELETE", fmt.Sprintf("/api/birthdays/%d", b.ID), `{}`), 500, "internal")
	hn.store.failSharedNotes = nil
	if len(hn.store.shares) != 1 || len(hn.store.gifts) != 1 || len(hn.store.notes) != 1 {
		t.Fatalf("a failed cleanup was partly kept: shares %d gifts %d notes %d", len(hn.store.shares), len(hn.store.gifts), len(hn.store.notes))
	}
}

func TestNoteWriteLockOrderAndRaceWithUnshare(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice)
	var log []string
	hn.store.lockLog = &log
	hn.putNote(alice, d.ID, `{"text":"n"}`)
	want := []string{fmt.Sprintf("lock-shared:%d", d.ID), fmt.Sprintf("lock-user:%d", hn.uid(alice))}
	if !slices.Equal(log, want) {
		t.Errorf("lock order = %v, want %v", log, want)
	}
	log = nil
	hn.wantStatus(hn.as(alice, "DELETE", notePath(d.ID), `{}`), 204, "")
	if !slices.Equal(log, want) {
		t.Errorf("delete lock order = %v, want %v", log, want)
	}
	// An unshare that wins the lock race removes access: the PUT is a 404 and stores nothing.
	hn.store.lockLog = nil
	hn.store.onLockShared = &lockHook{fn: func(tx *fakeStore, id int64) {
		tx.shares = slices.DeleteFunc(tx.shares, func(s fShare) bool { return s.BirthdayID == id && s.Email == alice })
	}}
	hn.wantStatus(hn.as(alice, "PUT", notePath(d.ID), `{"text":"late"}`), 404, "not_found")
	if len(hn.store.notes) != 0 {
		t.Fatalf("a raced PUT stored %+v", hn.store.notes)
	}
}
