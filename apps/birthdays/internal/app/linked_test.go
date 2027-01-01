package app

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

// Link-group visibility on the date detail : linked notes, gifts and linked_with.

type linkedWithT struct {
	Email   string `json:"email"`
	ICut    bool   `json:"i_cut"`
	Sharing bool   `json:"sharing"`
}

// linkedFx is alice, bob and carol each owning one copy (a, b, c) of one link group, each with a shared note and a
// shared gift "G-<name>" plus a private gift "P-<name>".
type linkedFx struct {
	hn      *harness
	a, b, c int64
}

func newLinkedFx(t *testing.T) *linkedFx {
	hn := threeUsers(t)
	f := &linkedFx{hn: hn}
	f.a = hn.mkDates(alice, 1)[0]
	f.b = hn.mkDates(bob, 1)[0]
	f.c = hn.mkDates(carol, 1)[0]
	hn.groupTogether(f.a, f.b, f.c)
	for _, w := range []struct {
		email string
		id    int64
		name  string
	}{{alice, f.a, "alice"}, {bob, f.b, "bob"}, {carol, f.c, "carol"}} {
		hn.putNote(w.email, w.id, fmt.Sprintf(`{"text":"N-%s","shared":true}`, w.name))
		hn.addGift(w.email, w.id, "G-"+w.name, true)
		hn.addGift(w.email, w.id, "P-"+w.name, false)
	}
	return f
}

func (f *linkedFx) cut(cutter, target string) {
	f.hn.store.linkCuts = append(f.hn.store.linkCuts, fLinkCut{GroupID: f.groupOf(f.a), CutterID: f.hn.uid(cutter), TargetID: f.hn.uid(target)})
}

// groupTogetherInto puts date id into the link group that date in already holds.
func (hn *harness) groupTogetherInto(in, id int64) {
	b, _ := hn.store.birthdayByID(in)
	for i := range hn.store.birthdays {
		if hn.store.birthdays[i].ID == id {
			hn.store.birthdays[i].LinkGroupID = b.LinkGroupID
		}
	}
}

func (hn *harness) giftsOf(email string, id int64) []gift {
	hn.t.Helper()
	raw, ok := hn.rawDetail(email, id)["gifts"]
	if !ok {
		hn.t.Fatalf("%s: detail has no gifts key", email)
	}
	var out []gift
	decode(hn.t, string(raw), &out)
	return out
}

func giftTextsInOrder(gs []gift) []string {
	out := []string{}
	for _, g := range gs {
		out = append(out, g.Text)
	}
	return out
}

func (hn *harness) linkedWithOf(email string, id int64) []linkedWithT {
	hn.t.Helper()
	raw, ok := hn.rawDetail(email, id)["linked_with"]
	if !ok || string(raw) == "null" {
		hn.t.Fatalf("%s: linked_with missing or null (%s)", email, raw)
	}
	var out []linkedWithT
	decode(hn.t, string(raw), &out)
	return out
}

func (hn *harness) wantNotes(email string, id int64, want ...string) {
	hn.t.Helper()
	if got := noteTexts(hn.notesOf(email, id)); !slices.Equal(got, want) {
		hn.t.Fatalf("%s notes = %v, want %v", email, got, want)
	}
}

func (hn *harness) wantGifts(email string, id int64, want ...string) {
	hn.t.Helper()
	if got := giftTextsInOrder(hn.giftsOf(email, id)); !slices.Equal(got, want) {
		hn.t.Fatalf("%s gifts = %v, want %v", email, got, want)
	}
}

func (hn *harness) wantLinkedWith(email string, id int64, want ...linkedWithT) {
	hn.t.Helper()
	got := hn.linkedWithOf(email, id)
	if len(got) == 0 && len(want) == 0 {
		return
	}
	if !slices.Equal(got, want) {
		hn.t.Fatalf("%s linked_with = %+v, want %+v", email, got, want)
	}
}

func TestLinkedChainSeesEveryone(t *testing.T) {
	f := newLinkedFx(t)
	hn := f.hn
	hn.wantNotes(alice, f.a, "N-alice", "N-bob", "N-carol")
	hn.wantNotes(bob, f.b, "N-bob", "N-alice", "N-carol")
	hn.wantNotes(carol, f.c, "N-carol", "N-alice", "N-bob")
	hn.wantGifts(alice, f.a, "G-alice", "P-alice", "G-bob", "G-carol")
	hn.wantGifts(bob, f.b, "G-alice", "G-bob", "P-bob", "G-carol")
	hn.wantGifts(carol, f.c, "G-alice", "G-bob", "G-carol", "P-carol")
	hn.wantLinkedWith(alice, f.a, linkedWithT{bob, false, true}, linkedWithT{carol, false, true})
	hn.wantLinkedWith(bob, f.b, linkedWithT{alice, false, true}, linkedWithT{carol, false, true})
	hn.wantLinkedWith(carol, f.c, linkedWithT{alice, false, true}, linkedWithT{bob, false, true})
	for _, g := range hn.giftsOf(alice, f.a) {
		if g.AuthorEmail != alice && (g.Mine || !g.Shared) {
			t.Fatalf("linked gift flags wrong: %+v", g)
		}
	}
	for _, n := range hn.notesOf(alice, f.a)[1:] {
		if n.Mine || !n.Shared || n.UpdatedAt == "" {
			t.Fatalf("linked note flags wrong: %+v", n)
		}
	}
}

func TestLinkedCutHidesOnlyThatPair(t *testing.T) {
	f := newLinkedFx(t)
	hn := f.hn
	f.cut(alice, carol)
	hn.wantNotes(alice, f.a, "N-alice", "N-bob")
	hn.wantNotes(carol, f.c, "N-carol", "N-bob")
	hn.wantNotes(bob, f.b, "N-bob", "N-alice", "N-carol")
	hn.wantGifts(alice, f.a, "G-alice", "P-alice", "G-bob")
	hn.wantGifts(carol, f.c, "G-bob", "G-carol", "P-carol")
	hn.wantGifts(bob, f.b, "G-alice", "G-bob", "P-bob", "G-carol")
	hn.wantLinkedWith(alice, f.a, linkedWithT{bob, false, true}, linkedWithT{carol, true, false})
	hn.wantLinkedWith(carol, f.c, linkedWithT{alice, false, false}, linkedWithT{bob, false, true})
	hn.wantLinkedWith(bob, f.b, linkedWithT{alice, false, true}, linkedWithT{carol, false, true})
	// Uncut restores.
	hn.store.linkCuts = nil
	hn.wantNotes(alice, f.a, "N-alice", "N-bob", "N-carol")
	hn.wantLinkedWith(alice, f.a, linkedWithT{bob, false, true}, linkedWithT{carol, false, true})
}

func TestLinkedCutIsSymmetricInEffect(t *testing.T) {
	f := newLinkedFx(t)
	f.cut(carol, alice) // the other direction
	f.hn.wantNotes(alice, f.a, "N-alice", "N-bob")
	f.hn.wantNotes(carol, f.c, "N-carol", "N-bob")
	f.hn.wantLinkedWith(alice, f.a, linkedWithT{bob, false, true}, linkedWithT{carol, false, false})
	f.hn.wantLinkedWith(carol, f.c, linkedWithT{alice, true, false}, linkedWithT{bob, false, true})
}

func TestLinkedUnsharedItemsNeverReachOthers(t *testing.T) {
	f := newLinkedFx(t)
	hn := f.hn
	hn.putNote(carol, f.c, `{"text":"secret","shared":false}`)
	hn.wantNotes(alice, f.a, "N-alice", "N-bob")
	hn.wantNotes(carol, f.c, "secret", "N-alice", "N-bob")
	hn.wantNotes(bob, f.b, "N-bob", "N-alice")
	hn.wantGifts(alice, f.a, "G-alice", "P-alice", "G-bob", "G-carol")
	hn.wantGifts(bob, f.b, "G-alice", "G-bob", "P-bob", "G-carol")
}

func TestLinkedUngroupedSeesOnlyOwn(t *testing.T) {
	hn := threeUsers(t)
	a := hn.mkDates(alice, 1)[0]
	b := hn.mkDates(bob, 1)[0]
	hn.putNote(alice, a, `{"text":"N-alice","shared":true}`)
	hn.putNote(bob, b, `{"text":"N-bob","shared":true}`)
	hn.addGift(bob, b, "G-bob", true)
	hn.wantNotes(alice, a, "N-alice")
	hn.wantGifts(alice, a)
	hn.wantLinkedWith(alice, a)
	hn.wantNotes(bob, b, "N-bob")
}

func TestLinkedTwoCopyMemberCountsOnce(t *testing.T) {
	f := newLinkedFx(t)
	hn := f.hn
	b2 := hn.mkDates(bob, 1)[0]
	hn.groupTogetherInto(f.a, b2) // (in, id)
	hn.putNote(bob, b2, `{"text":"N-bob-2","shared":true}`)
	hn.addGift(bob, b2, "G-bob-2", true)
	older := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for i := range hn.store.notes {
		switch hn.store.notes[i].BirthdayID {
		case f.b:
			hn.store.notes[i].UpdatedAt = older
		case b2:
			hn.store.notes[i].UpdatedAt = older.Add(time.Hour)
		}
	}
	hn.wantNotes(alice, f.a, "N-alice", "N-bob-2", "N-carol")
	hn.wantGifts(alice, f.a, "G-alice", "P-alice", "G-bob", "G-carol", "G-bob-2")
	hn.wantLinkedWith(alice, f.a, linkedWithT{bob, false, true}, linkedWithT{carol, false, true})
}

func TestLinkedOneMemberAndEmptiedGroups(t *testing.T) {
	hn := threeUsers(t)
	a := hn.mkDates(alice, 1)[0]
	hn.groupTogether(a)
	hn.putNote(alice, a, `{"text":"mine","shared":true}`)
	hn.wantNotes(alice, a, "mine")
	hn.wantLinkedWith(alice, a)
	// A group whose other copies were deleted.
	f := newLinkedFx(t)
	f.hn.deleteDates(f.b, f.c)
	f.hn.wantNotes(alice, f.a, "N-alice")
	f.hn.wantLinkedWith(alice, f.a)
}

// seedAuthorNote writes a note row straight into the fake: a non-owner can no longer write one through the API, but the
// merge still has to handle a row whose author is not the date's owner (the multi-author ordering tests).
func (hn *harness) seedAuthorNote(email string, id int64, text string) {
	hn.t.Helper()
	hn.store.notes = append(hn.store.notes, fNote{BirthdayID: id, AuthorID: hn.uid(email), Text: text, Shared: true, UpdatedAt: time.Now()})
}

// seedAuthorGift is seedAuthorNote for a shared gift idea.
func (hn *harness) seedAuthorGift(email string, id int64, text string) {
	hn.t.Helper()
	hn.store.nextID++
	hn.store.gifts = append(hn.store.gifts, fGift{ID: hn.store.nextID, BirthdayID: id, AuthorID: hn.uid(email), Text: text, Shared: true})
}

func TestLinkedDedupesAuthorAlreadyListed(t *testing.T) {
	f := newLinkedFx(t)
	hn := f.hn
	hn.seedAuthorNote(bob, f.a, "N-bob-on-A")
	hn.wantNotes(alice, f.a, "N-alice", "N-bob-on-A", "N-carol")
	hn.wantGifts(alice, f.a, "G-alice", "P-alice", "G-bob", "G-carol")
}

func TestLinkedExistingOrderIsNeverResorted(t *testing.T) {
	hn := threeUsers(t)
	hn.viewerOf(dave)
	// Ungrouped date with other authors' rows: rows keep exactly the fake's override order.
	a := hn.mkDates(alice, 1)[0]
	hn.putNote(alice, a, `{"text":"N-alice","shared":true}`)
	hn.seedAuthorNote(carol, a, "N-carol")
	hn.seedAuthorNote(bob, a, "N-bob")
	hn.store.existingNotesOrder = []string{carol, alice, bob}
	hn.wantNotes(alice, a, "N-carol", "N-alice", "N-bob")
	// A grouped date: linked rows land before the first non-own row with a greater email, else at the end.
	hn.store.existingNotesOrder = nil
	d := hn.mkDates(dave, 1)[0]
	hn.groupTogether(a, d)
	hn.putNote(dave, d, `{"text":"N-dave","shared":true}`)
	hn.store.existingNotesOrder = []string{carol, alice, bob}
	// alice sees existing [carol, alice(own, mine), bob] + linked dave: no non-own row is greater than dave, so last.
	hn.wantNotes(alice, a, "N-carol", "N-alice", "N-bob", "N-dave")
	// An earlier email lands before the first greater non-own row: a unit check of the helper.
	got := insertLinkedNotes(
		[]noteJSON{{AuthorEmail: "m", Mine: true}, {AuthorEmail: "z"}, {AuthorEmail: "b"}},
		[]noteJSON{{AuthorEmail: "y"}, {AuthorEmail: "c"}})
	var emails []string
	for _, n := range got {
		emails = append(emails, n.AuthorEmail)
	}
	if want := []string{"m", "c", "y", "z", "b"}; !slices.Equal(emails, want) {
		t.Fatalf("insert order = %v, want %v", emails, want)
	}
}

func TestLinkedRecipientNoteOnMembersCopyIsNotLinked(t *testing.T) {
	f := newLinkedFx(t)
	hn := f.hn
	hn.viewerOf(dave)
	hn.seedAuthorNote(dave, f.b, "N-dave-on-B")
	hn.seedAuthorNote(carol, f.b, "N-carol-on-B")
	hn.seedAuthorGift(dave, f.b, "G-dave-on-B")
	hn.wantNotes(alice, f.a, "N-alice", "N-bob", "N-carol")
	hn.wantNotes(carol, f.c, "N-carol", "N-alice", "N-bob")
	hn.wantGifts(alice, f.a, "G-alice", "P-alice", "G-bob", "G-carol")
}

func TestLinkedNoteInsertedBeforeGreaterExistingRow(t *testing.T) {
	f := newLinkedFx(t)
	hn := f.hn
	hn.seedAuthorNote(carol, f.a, "N-carol-on-A") // carol also has a note on alice's own date: an existing non-own row
	hn.store.existingNotesOrder = []string{carol, alice}
	// existing [carol-on-A, alice(own)]; the linked bob sorts before carol, so it lands first; the linked carol is
	// dropped (already present).
	hn.wantNotes(alice, f.a, "N-bob", "N-carol-on-A", "N-alice")
}

func TestLinkedIgnoresAuthorsSectionToggles(t *testing.T) {
	f := newLinkedFx(t)
	hn := f.hn
	hn.patchKind(bob, kindBirthdayID, `{"gift_ideas":false,"notes":false}`)
	hn.wantNotes(alice, f.a, "N-alice", "N-bob", "N-carol")
	hn.wantGifts(alice, f.a, "G-alice", "P-alice", "G-bob", "G-carol")
}

func TestLinkedViewerSectionTogglesGateTheMerge(t *testing.T) {
	f := newLinkedFx(t)
	hn := f.hn
	hn.patchKind(alice, kindBirthdayID, `{"notes":false}`)
	d := hn.rawDetail(alice, f.a)
	if _, ok := d["notes"]; ok {
		t.Fatal("notes key present with notes off")
	}
	hn.wantGifts(alice, f.a, "G-alice", "P-alice", "G-bob", "G-carol")
	hn.patchKind(alice, kindBirthdayID, `{"notes":true,"gift_ideas":false}`)
	if got := hn.giftsOf(alice, f.a); len(got) != 0 {
		t.Fatalf("gifts with the section off = %+v", got)
	}
	hn.wantNotes(alice, f.a, "N-alice", "N-bob", "N-carol")
	if string(hn.rawDetail(alice, f.a)["gifts"]) != "[]" {
		t.Fatal("gifts must be [] with the section off")
	}
}

func TestLinkedWithExactBody(t *testing.T) {
	f := newLinkedFx(t)
	f.cut(alice, carol)
	raw := f.hn.rawDetail(alice, f.a)["linked_with"]
	want := `[{"email":"bob@example.test","i_cut":false,"sharing":true},{"email":"carol@example.test","i_cut":true,"sharing":false}]`
	if string(raw) != want {
		t.Fatalf("linked_with = %s, want %s", raw, want)
	}
}

func TestLinkedWithIsEmptyArrayNotNull(t *testing.T) {
	hn := threeUsers(t)
	a := hn.mkDates(alice, 1)[0]
	if raw := string(hn.rawDetail(alice, a)["linked_with"]); raw != "[]" {
		t.Fatalf("linked_with = %s, want []", raw)
	}
}

func TestLinkedStoreFailuresAre500(t *testing.T) {
	steps := map[string]string{
		"ListLinkedNotes": "list linked notes",
		"ListLinkedGifts": "list linked gifts",
		"ListLinkedWith":  "list linked with",
	}
	for query, step := range steps {
		t.Run(query, func(t *testing.T) {
			f := newLinkedFx(t)
			f.hn.store.failLinkedQuery = query
			rec := f.hn.as(alice, "GET", fmt.Sprintf("/api/birthdays/%d", f.a), "")
			f.hn.wantStatus(rec, 500, "internal")
			logs := f.hn.logs.String()
			if n := strings.Count(logs, "level=ERROR"); n != 1 || !strings.Contains(logs, fmt.Sprintf("step=%q", step)) {
				t.Fatalf("want one ERROR naming %q, got:\n%s", step, logs)
			}
		})
	}
}
