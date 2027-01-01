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

// seedNote stores a note by another author straight in the fake (no route lets a non-owner write on the date).
func (hn *harness) seedNote(email string, id int64, text string, shared bool) {
	hn.t.Helper()
	if _, ok := hn.store.users[email]; !ok {
		hn.store.seedUsers(email)
	}
	hn.store.notes = append(hn.store.notes, fNote{BirthdayID: id, AuthorID: hn.uid(email), Text: text, Shared: shared})
}

func TestNoteVisibilityAndOwnerOnlyAccess(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.putNote(alice, b.ID, `{"text":"a-private"}`)
	hn.seedNote(bob, b.ID, "b-shared", true)
	hn.seedNote(carol, b.ID, "c-private", false)
	ns := hn.notesOf(alice, b.ID)
	if got := noteTexts(ns); !slices.Equal(got, []string{"a-private", "b-shared"}) {
		t.Errorf("alice sees %v, want her own note then the shared one", got)
	}
	for _, n := range ns {
		if n.Mine != (n.AuthorEmail == alice) {
			t.Errorf("note %q mine=%t author=%s", n.Text, n.Mine, n.AuthorEmail)
		}
	}
	// A non-owner cannot read or write anything on the date.
	hn.wantStatus(hn.as(bob, "GET", fmt.Sprintf("/api/birthdays/%d", b.ID), ""), 404, "not_found")
	hn.wantStatus(hn.as(bob, "PUT", notePath(b.ID), `{"text":"x"}`), 404, "not_found")
	hn.wantStatus(hn.as(bob, "DELETE", notePath(b.ID), `{}`), 404, "not_found")
	if len(hn.store.notes) != 3 {
		t.Fatalf("%d notes remain, want the three untouched", len(hn.store.notes))
	}
	// DELETE touches only the caller's note; with none it is a 204 no-op.
	hn.wantStatus(hn.as(alice, "DELETE", notePath(b.ID), `{}`), 204, "")
	hn.wantStatus(hn.as(alice, "DELETE", notePath(b.ID), `{}`), 204, "")
	if len(hn.store.notes) != 2 {
		t.Fatalf("%d notes remain, want bob's and carol's", len(hn.store.notes))
	}
}

func TestDetailNotesOrderOwnFirstThenByAuthorEmail(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	// Creation order carol, bob; the author emails sort bob < carol, and alice (the viewer) is first regardless.
	hn.seedNote(carol, b.ID, "c", true)
	hn.seedNote(bob, b.ID, "b", true)
	hn.putNote(alice, b.ID, `{"text":"a"}`)
	if got := noteTexts(hn.notesOf(alice, b.ID)); !slices.Equal(got, []string{"a", "b", "c"}) {
		t.Fatalf("alice sees %v", got)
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

func TestNoteWriteLockOrderAndRaceWithDelete(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(alice, sam)
	var log []string
	hn.store.lockLog = &log
	hn.putNote(alice, d.ID, `{"text":"n"}`)
	want := []string{fmt.Sprintf("lock-user:%d", hn.uid(alice)), fmt.Sprintf("lock-row:%d", d.ID)}
	if !slices.Equal(log, want) {
		t.Errorf("lock order = %v, want %v", log, want)
	}
	log = nil
	hn.wantStatus(hn.as(alice, "DELETE", notePath(d.ID), `{}`), 204, "")
	if !slices.Equal(log, want) {
		t.Errorf("delete lock order = %v, want %v", log, want)
	}
	// An owner delete that wins the lock race removes the date: the PUT is a 404 and stores nothing.
	hn.store.lockLog = nil
	hn.store.onLockRow = &lockHook{fn: func(tx *fakeStore, id int64) {
		tx.birthdays = slices.DeleteFunc(tx.birthdays, func(b fBirthday) bool { return b.ID == id })
	}}
	hn.wantStatus(hn.as(alice, "PUT", notePath(d.ID), `{"text":"late"}`), 404, "not_found")
	if len(hn.store.notes) != 0 {
		t.Fatalf("a raced PUT stored %+v", hn.store.notes)
	}
}

// Every owner write that goes through inDateLock takes LockUser then LockBirthdayRow, and a date deleted since the
// handler's first check answers 404 and stores nothing; a write that skips the row lock fails here.
func TestOwnerWritesRaceWithDeleteTakeUserThenRowLock(t *testing.T) {
	cases := []struct {
		name, method, body string
		path               func(id int64) string
		seed               func(hn *harness, id int64)
	}{
		{"note put", "PUT", `{"text":"late"}`, notePath, nil},
		{"note delete", "DELETE", `{}`, notePath, func(hn *harness, id int64) { hn.putNote(alice, id, `{"text":"n"}`) }},
		{"gift add", "POST", `{"text":"late"}`, func(id int64) string { return fmt.Sprintf("/api/birthdays/%d/gifts", id) }, nil},
		{"send-hour put", "PUT", `{"send_hour":9}`, sendHourPath, nil},
		{"send-hour delete", "DELETE", `{}`, sendHourPath, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			hn := newHarness(t)
			d := hn.create(alice, sam)
			if c.seed != nil {
				c.seed(hn, d.ID)
			}
			notes, gifts, hours := len(hn.store.notes), len(hn.store.gifts), len(hn.store.sendHours)
			var log []string
			hn.store.lockLog = &log
			hn.store.onLockRow = &lockHook{fn: func(tx *fakeStore, id int64) {
				tx.birthdays = slices.DeleteFunc(tx.birthdays, func(b fBirthday) bool { return b.ID == id })
			}}
			hn.wantStatus(hn.as(alice, c.method, c.path(d.ID), c.body), 404, "not_found")
			want := []string{fmt.Sprintf("lock-user:%d", hn.uid(alice)), fmt.Sprintf("lock-row:%d", d.ID)}
			if !slices.Equal(log, want) {
				t.Errorf("lock log = %v, want %v", log, want)
			}
			if len(hn.store.notes) != notes || len(hn.store.gifts) != gifts || len(hn.store.sendHours) != hours {
				t.Errorf("a raced write changed stored rows")
			}
		})
	}
}

func TestGiftWriteLockOrderAndRaceWithDelete(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(alice, sam)
	var log []string
	hn.store.lockLog = &log
	hn.addGift(alice, d.ID, "socks", false)
	want := []string{fmt.Sprintf("lock-user:%d", hn.uid(alice)), fmt.Sprintf("lock-row:%d", d.ID)}
	if !slices.Equal(log, want) {
		t.Errorf("lock order = %v, want %v", log, want)
	}
	// An owner delete that wins the lock race removes the date: the POST is a 404 and stores nothing more.
	hn.store.lockLog = nil
	hn.store.onLockRow = &lockHook{fn: func(tx *fakeStore, id int64) {
		tx.birthdays = slices.DeleteFunc(tx.birthdays, func(b fBirthday) bool { return b.ID == id })
	}}
	hn.wantStatus(hn.as(alice, "POST", fmt.Sprintf("/api/birthdays/%d/gifts", d.ID), `{"text":"late"}`), 404, "not_found")
	if len(hn.store.gifts) != 1 {
		t.Fatalf("a raced POST left %+v, want only the first gift", hn.store.gifts)
	}
}
