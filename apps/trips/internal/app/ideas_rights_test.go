package app

import (
	"fmt"
	"strings"
	"testing"
)

// putIdeaBody is a valid full replacement of an Anytime idea at the given version.
func putIdeaBody(version int) string { return body(ideaBase(), "title", "Edited", "version", version) }

func TestIdeaEditAndDeleteRights(t *testing.T) {
	for _, c := range []struct {
		label   string
		author  string // "" is a former member
		actor   string
		allowed bool
	}{
		{"viewer edits own", pViewer, pViewer, true},
		{"viewer edits owner's", pOwner, pViewer, false},
		{"viewer edits editor's", pEditor, pViewer, false},
		{"viewer edits a former member's", "", pViewer, false},
		{"editor edits owner's", pOwner, pEditor, true},
		{"editor edits viewer's", pViewer, pEditor, true},
		{"editor edits a former member's", "", pEditor, true},
		{"owner edits viewer's", pViewer, pOwner, true},
		{"owner edits a former member's", "", pOwner, true},
		{"editor edits own", pEditor, pEditor, true},
		{"odd role edits own", pOdd, pOdd, false},
	} {
		for _, method := range []string{"PUT", "DELETE"} {
			hn := newHarness(t)
			id := seedLong(hn.store)
			idea := seedIdeaBy(hn.store, id, c.author, "Theirs")
			b := `{"version":1}`
			if method == "PUT" {
				b = putIdeaBody(1)
			}
			before := snapshot(hn.store)
			rec := hn.as(c.actor, req{method: method, path: ideaURL(id, idea), body: b})
			label := fmt.Sprintf("%s %s", c.label, method)
			switch {
			case c.allowed && method == "PUT":
				wantCode(t, label, rec, 200, "-")
				if stored, _ := storedIdea(t, hn.store, idea); stored.Title != "Edited" || stored.Version != 2 {
					t.Errorf("%s: stored %+v", label, stored)
				}
			case c.allowed:
				wantCode(t, label, rec, 204, "-")
				if _, ok := storedIdea(t, hn.store, idea); ok {
					t.Errorf("%s: idea still stored", label)
				}
			default:
				wantCode(t, label, rec, 403, "role_denied")
				if snapshot(hn.store) != before {
					t.Errorf("%s: a denied write changed rows", label)
				}
			}
		}
	}
}

func TestIdeaNonMemberGetsTheMissingTripAnswer(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	idea := seedIdeaBy(hn.store, id, pViewer, "Mine")
	draft := seedTripDates(hn.store, "draft", "2027-03-01", "2027-03-10", "UTC")
	var bodies []string
	for _, c := range []struct {
		method, path, b string
		who             string
	}{
		{"POST", ideasURL(id), body(ideaBase()), pStranger},
		{"PUT", ideaURL(id, idea), putIdeaBody(1), pStranger},
		{"DELETE", ideaURL(id, idea), `{"version":1}`, pStranger},
		{"POST", ideasURL(draft), body(ideaBase()), pEditor},
		{"POST", ideasURL(98765), body(ideaBase()), pOwner},
	} {
		rec := hn.as(c.who, req{method: c.method, path: c.path, body: c.b})
		wantCode(t, c.method+" "+c.path, rec, 404, "trip_not_found")
		bodies = append(bodies, rec.Body.String())
	}
	for _, b := range bodies[1:] {
		if b != bodies[0] {
			t.Errorf("a hidden trip answers with different bytes: %q vs %q", b, bodies[0])
		}
	}
}

func TestIdeaDraftTripIdeasAreOwnerOnly(t *testing.T) {
	hn := newHarness(t)
	draft := seedTripDates(hn.store, "draft", "2027-03-01", "2027-03-10", "UTC")
	createIdea(t, hn, pOwner, draft, body(ideaBase()))
	wantCode(t, "viewer on a draft", hn.as(pViewer, req{method: "POST", path: ideasURL(draft), body: body(ideaBase())}), 404, "trip_not_found")
}

func TestIdeaStaleWriteIsA409WithTheCurrentIdea(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	seedDisplayName(hn.store, pViewer, "Vera")
	idea := seedIdeaBy(hn.store, id, pViewer, "Mine")
	if rec := hn.as(pViewer, req{method: "PUT", path: ideaURL(id, idea), body: putIdeaBody(1)}); rec.Code != 200 {
		t.Fatalf("first save = %d %q", rec.Code, rec.Body.String())
	}
	before := snapshot(hn.store)
	for _, c := range []struct{ method, b string }{{"PUT", putIdeaBody(1)}, {"DELETE", `{"version":1}`}} {
		rec := hn.as(pViewer, req{method: c.method, path: ideaURL(id, idea), body: c.b})
		wantCode(t, c.method+" stale", rec, 409, "version_conflict")
		var got ideaConflictResp
		decode(t, rec.Body.String(), &got)
		if got.Current.ID != idea || got.Current.Version != 2 || got.Current.Title != "Edited" || !got.Current.CanEdit ||
			got.Current.AuthorName == nil || *got.Current.AuthorName != "Vera" {
			t.Errorf("%s conflict current %+v", c.method, got.Current)
		}
	}
	if snapshot(hn.store) != before {
		t.Error("a stale write changed rows")
	}
	// The conflict's can_edit is for the caller: a viewer sees someone else's idea as read-only.
	rec := hn.as(pEditor, req{method: "PUT", path: ideaURL(id, idea), body: putIdeaBody(1)})
	var got ideaConflictResp
	decode(t, rec.Body.String(), &got)
	if rec.Code != 409 || !got.Current.CanEdit {
		t.Errorf("editor conflict %d %+v", rec.Code, got.Current)
	}
	other := seedIdeaBy(hn.store, id, pOwner, "Owner's")
	rec = hn.as(pViewer, req{method: "PUT", path: ideaURL(id, other), body: putIdeaBody(7)})
	decode(t, rec.Body.String(), &got)
	if rec.Code != 409 || got.Current.CanEdit {
		t.Errorf("viewer conflict on another's idea %d %+v", rec.Code, got.Current)
	}
}

func TestIdeaGoneIs410(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	other := seedLong(hn.store)
	foreign := seedIdeaBy(hn.store, other, pViewer, "Elsewhere")
	idea := seedIdeaBy(hn.store, id, pViewer, "Mine")
	wantCode(t, "setup delete", hn.as(pViewer, req{method: "DELETE", path: ideaURL(id, idea), body: `{"version":1}`}), 204, "-")
	// A denied caller is told the idea is gone before the edit right is looked at, and a good body is not needed for 410.
	for _, p := range []string{ideaURL(id, idea), ideaURL(id, 9999), ideaURL(id, foreign), tripURL(id) + "/ideas/01", tripURL(id) + "/ideas/abc"} {
		wantCode(t, "PUT "+p, hn.as(pViewer, req{method: "PUT", path: p, body: putIdeaBody(1)}), 410, "item_gone")
		wantCode(t, "DELETE "+p, hn.as(pViewer, req{method: "DELETE", path: p, body: `{"version":1}`}), 410, "item_gone")
	}
	if _, ok := storedIdea(t, hn.store, foreign); !ok {
		t.Error("another trip's idea was deleted")
	}
}

func TestIdeaDeleteValidation(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	idea := seedIdeaBy(hn.store, id, pViewer, "Mine")
	for _, b := range []string{`{}`, `{"version":0}`, `{"version":"1"}`, `{"version":null}`, `{"version":1.5}`} {
		wantCode(t, "delete "+b, hn.as(pViewer, req{method: "DELETE", path: ideaURL(id, idea), body: b}), 400, "invalid_version")
	}
	wantCode(t, "not an object", hn.as(pViewer, req{method: "DELETE", path: ideaURL(id, idea), body: `[]`}), 400, "invalid_body")
	wantCode(t, "delete", hn.as(pViewer, req{method: "DELETE", path: ideaURL(id, idea), body: `{"version":1}`}), 204, "-")
	if _, ok := storedIdea(t, hn.store, idea); ok {
		t.Error("idea still stored after a 204")
	}
}

func TestIdeaCapIs500(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	for i := 0; i < maxIdeasPerTrip-1; i++ {
		seedIdeaBy(hn.store, id, pViewer, fmt.Sprintf("idea %d", i))
	}
	createIdea(t, hn, pViewer, id, body(ideaBase()))
	before := snapshot(hn.store)
	wantCode(t, "501st", hn.as(pViewer, req{method: "POST", path: ideasURL(id), body: body(ideaBase())}), 409, "too_many_ideas")
	if snapshot(hn.store) != before {
		t.Error("the refused create changed rows")
	}
	// At the cap an update still works, a delete frees a slot, and the cap is per trip.
	first := hn.store.ideaRows()[0]
	wantCode(t, "update at the cap", hn.as(pViewer, req{method: "PUT", path: ideaURL(id, first.ID), body: putIdeaBody(int(first.Version))}), 200, "-")
	wantCode(t, "delete at the cap", hn.as(pViewer, req{method: "DELETE", path: ideaURL(id, first.ID), body: `{"version":2}`}), 204, "-")
	createIdea(t, hn, pViewer, id, body(ideaBase()))
	other := seedLong(hn.store)
	createIdea(t, hn, pViewer, other, body(ideaBase()))
	// anchor_gone is answered before the cap.
	foreign := seedFood(hn.store, other, "Elsewhere", "2027-03-02", 1)
	wantCode(t, "anchor before cap", hn.as(pViewer, req{method: "POST", path: ideasURL(id), body: body(ideaBase(), "item_id", foreign)}), 409, "anchor_gone")
}

func TestIdeaWriteGuardsAndBodyLimit(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	// The largest valid note (500 runes, each escaped to 12 bytes) is far over 4 KiB and under 64 KiB.
	note := strings.Repeat("\U0001F600", 500)
	escaped := strings.Repeat(`\ud83d\ude00`, 500)
	b := `{"type":"food","title":"Big","note":"` + escaped + `"}`
	if len(b) <= maxBody {
		t.Fatalf("body is %d bytes, want over %d", len(b), maxBody)
	}
	got := createIdea(t, hn, pViewer, id, b)
	if got.Note != note {
		t.Errorf("note round-trip %q", got.Note)
	}
}

// ---- the trip view ----------------------------------------------------------------------------------------------------------

func TestTripViewIdeasAndCanEditForEveryRole(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	seedDisplayName(hn.store, pViewer, "Vera")
	seedDisplayName(hn.store, pOwner, "")
	byViewer := seedIdeaBy(hn.store, id, pViewer, "By viewer")
	byOwner := seedIdeaBy(hn.store, id, pOwner, "By owner")
	byEditor := seedIdeaBy(hn.store, id, pEditor, "By editor")
	byFormer := seedIdeaBy(hn.store, id, "", "By former")
	want := map[string]map[int64]bool{
		pViewer: {byViewer: true, byOwner: false, byEditor: false, byFormer: false},
		pEditor: {byViewer: true, byOwner: true, byEditor: true, byFormer: true},
		pOwner:  {byViewer: true, byOwner: true, byEditor: true, byFormer: true},
	}
	for who, canEdit := range want {
		rec := hn.as(who, req{method: "GET", path: viewURL(id)})
		var got viewResp
		decode(t, rec.Body.String(), &got)
		if rec.Code != 200 || len(got.Ideas) != 4 {
			t.Fatalf("%s view = %d %q", who, rec.Code, rec.Body.String())
		}
		for _, i := range got.Ideas {
			if i.CanEdit != canEdit[i.ID] {
				t.Errorf("%s: idea %d can_edit = %v, want %v", who, i.ID, i.CanEdit, canEdit[i.ID])
			}
			// can_edit in the view is exactly the server check: the same call really is refused or accepted.
			status := 200
			if !canEdit[i.ID] {
				status = 403
			}
			put := hn.as(who, req{method: "PUT", path: ideaURL(id, i.ID), body: body(ideaBase(), "version", i.Version)})
			if put.Code != status {
				t.Errorf("%s: PUT idea %d = %d, can_edit says %d", who, i.ID, put.Code, status)
			}
		}
	}
}

func TestTripViewIdeaAuthors(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	seedDisplayName(hn.store, pViewer, "Vera")
	seedDisplayName(hn.store, pEditor, "")
	seedIdeaBy(hn.store, id, pViewer, "Named")
	seedIdeaBy(hn.store, id, "Viewer@X.Y", "Mixed case")
	seedIdeaBy(hn.store, id, pEditor, "No name")
	seedIdeaBy(hn.store, id, "", "Former")
	rec := hn.as(pOwner, req{method: "GET", path: viewURL(id)})
	var got viewResp
	decode(t, rec.Body.String(), &got)
	byTitle := map[string]ideaOut{}
	for _, i := range got.Ideas {
		byTitle[i.Title] = i
	}
	if n := byTitle["Named"]; n.AuthorName == nil || *n.AuthorName != "Vera" || n.AuthorEmail == nil || *n.AuthorEmail != pViewer {
		t.Errorf("named %+v", n)
	}
	if n := byTitle["Mixed case"]; n.AuthorName == nil || *n.AuthorName != "Vera" {
		t.Errorf("mixed case %+v", n)
	}
	if n := byTitle["No name"]; n.AuthorName != nil || n.AuthorEmail == nil || *n.AuthorEmail != pEditor {
		t.Errorf("no name %+v", n)
	}
	if n := byTitle["Former"]; n.AuthorName != nil || n.AuthorEmail != nil {
		t.Errorf("former %+v", n)
	}
	// A name set later shows on the next read: it is the author's current name.
	seedDisplayName(hn.store, pEditor, "Eddie")
	decode(t, hn.as(pOwner, req{method: "GET", path: viewURL(id)}).Body.String(), &got)
	for _, i := range got.Ideas {
		if i.Title == "No name" && (i.AuthorName == nil || *i.AuthorName != "Eddie") {
			t.Errorf("renamed author %+v", i)
		}
	}
}

func TestTripViewIdeasAreOrderedAndNeverNull(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	rec := hn.as(pViewer, req{method: "GET", path: viewURL(id)})
	if !strings.Contains(rec.Body.String(), `"ideas":[]`) {
		t.Errorf("empty view body %q", rec.Body.String())
	}
	first := seedIdeaBy(hn.store, id, pViewer, "First")
	second := seedIdeaBy(hn.store, id, pViewer, "Second")
	var got viewResp
	decode(t, hn.as(pViewer, req{method: "GET", path: viewURL(id)}).Body.String(), &got)
	if len(got.Ideas) != 2 || got.Ideas[0].ID != first || got.Ideas[1].ID != second {
		t.Errorf("ideas %+v", got.Ideas)
	}
}

// ---- a failed author-name lookup ---------------------------------------------------------------------------------------------

// The write is already committed when the names are read, so a failed lookup must not turn a 201 or 200 into an error
// (the person would retry a write that stands); the 409 still carries the current idea; the view, which only reads, fails.
func TestFailedAuthorNameLookup(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	id := seedLong(hn.store)
	seedDisplayName(hn.store, pViewer, "Vera")
	mine := seedIdeaBy(hn.store, id, pViewer, "Mine")
	hn.store.failIdeaAuthorNames = errBoom

	rec := hn.as(pViewer, req{method: "POST", path: ideasURL(id), body: body(ideaBase())})
	var created ideaResp
	decode(t, rec.Body.String(), &created)
	if rec.Code != 201 || created.Idea.AuthorName != nil || created.Idea.AuthorEmail == nil || *created.Idea.AuthorEmail != pViewer {
		t.Fatalf("create with failing names = %d %q", rec.Code, rec.Body.String())
	}
	if _, ok := storedIdea(t, hn.store, created.Idea.ID); !ok {
		t.Error("the create did not commit")
	}

	rec = hn.as(pViewer, req{method: "PUT", path: ideaURL(id, mine), body: putIdeaBody(1)})
	var updated ideaResp
	decode(t, rec.Body.String(), &updated)
	if rec.Code != 200 || updated.Idea.AuthorName != nil || updated.Idea.Title != "Edited" || updated.Idea.Version != 2 {
		t.Fatalf("update with failing names = %d %q", rec.Code, rec.Body.String())
	}
	if stored, _ := storedIdea(t, hn.store, mine); stored.Title != "Edited" {
		t.Error("the update did not commit")
	}

	rec = hn.as(pViewer, req{method: "PUT", path: ideaURL(id, mine), body: putIdeaBody(1)})
	var conflict ideaConflictResp
	decode(t, rec.Body.String(), &conflict)
	if rec.Code != 409 || conflict.Error != "version_conflict" || conflict.Current.ID != mine || conflict.Current.AuthorName != nil {
		t.Fatalf("conflict with failing names = %d %q", rec.Code, rec.Body.String())
	}

	wantCode(t, "delete", hn.as(pViewer, req{method: "DELETE", path: ideaURL(id, mine), body: `{"version":2}`}), 204, "-")

	wantPlainError(t, "view", hn.as(pViewer, req{method: "GET", path: viewURL(id)}), 500, "internal")
	if log := hn.logs.String(); !strings.Contains(log, "idea author names read failed") || strings.Contains(log, "Vera") {
		t.Errorf("log lacks the lookup failure or leaks a name: %s", log)
	}

	// Without the failure everything renders the name again.
	hn.store.failIdeaAuthorNames = nil
	created = ideaResp{}
	decode(t, hn.as(pViewer, req{method: "POST", path: ideasURL(id), body: body(ideaBase())}).Body.String(), &created)
	if created.Idea.AuthorName == nil || *created.Idea.AuthorName != "Vera" {
		t.Errorf("create after recovery %+v", created.Idea)
	}
}

func TestIdeaStoreFailureIs500WithoutTitles(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	id := seedLong(hn.store)
	idea := seedIdeaBy(hn.store, id, pViewer, "Secret title")
	hn.store.failIdeaStore = errBoom
	before := snapshot(hn.store)
	for _, c := range []struct{ method, path, b string }{
		{"POST", ideasURL(id), body(ideaBase(), "title", "Secret title")},
		{"PUT", ideaURL(id, idea), putIdeaBody(1)},
		{"DELETE", ideaURL(id, idea), `{"version":1}`},
	} {
		wantCode(t, c.method, hn.as(pViewer, req{method: c.method, path: c.path, body: c.b}), 500, "internal")
	}
	hn.store.failIdeaStore = nil
	if snapshot(hn.store) != before {
		t.Error("a failed write changed rows")
	}
	if log := hn.logs.String(); strings.Contains(log, "Secret title") || strings.Contains(log, pViewer) {
		t.Errorf("log leaks a title or an email: %s", log)
	}
}
