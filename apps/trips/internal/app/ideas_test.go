package app

import (
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// ---- helpers ---------------------------------------------------------------------------------------------------------------

func ideasURL(tripID int64) string { return tripURL(tripID) + "/ideas" }

func ideaURL(tripID, ideaID int64) string { return fmt.Sprintf("%s/ideas/%d", tripURL(tripID), ideaID) }

type ideaResp struct {
	Idea ideaOut `json:"idea"`
}

type ideaConflictResp struct {
	Error   string  `json:"error"`
	Current ideaOut `json:"current"`
}

// ideaBase is a valid Anytime idea body.
func ideaBase() map[string]any {
	return map[string]any{"type": "food", "title": "Tapas", "note": "ask about the sherry"}
}

// seedIdeaBy stores a food idea written by author ("" is a former member) in the Anytime list at version 1.
func seedIdeaBy(st *fakeStore, tripID int64, author, title string) int64 {
	i := db.Idea{TripID: tripID, Type: "food", Title: title, Version: 1}
	if author != "" {
		i.AuthorEmail = pgtype.Text{String: author, Valid: true}
	}
	return st.seedIdea(i)
}

func seedDisplayName(st *fakeStore, email, name string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	st.personSettings[email] = db.PersonSetting{Email: email, ColorScheme: "confetti", DisplayName: name}
}

func storedIdea(t *testing.T, st *fakeStore, id int64) (db.Idea, bool) {
	t.Helper()
	for _, i := range st.ideaRows() {
		if i.ID == id {
			return i, true
		}
	}
	return db.Idea{}, false
}

func createIdea(t *testing.T, hn *harness, who string, tripID int64, b string) ideaOut {
	t.Helper()
	rec := hn.as(who, req{method: "POST", path: ideasURL(tripID), body: b})
	if rec.Code != 201 {
		t.Fatalf("create idea %s = %d %q", b, rec.Code, rec.Body.String())
	}
	var got ideaResp
	decode(t, rec.Body.String(), &got)
	return got.Idea
}

// ---- create, update, delete -------------------------------------------------------------------------------------------------

func TestIdeaCreateByEveryRole(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	for _, who := range []string{pViewer, pEditor, pOwner} {
		got := createIdea(t, hn, who, id, body(ideaBase()))
		if got.ID == 0 || got.Version != 1 || !got.CanEdit || got.Title != "Tapas" || got.Note != "ask about the sherry" ||
			got.Type != "food" || got.ItemID != nil || got.Day != nil || got.CustomTypeID != nil ||
			got.AuthorEmail == nil || *got.AuthorEmail != who || got.AuthorName != nil {
			t.Errorf("%s created %+v", who, got)
		}
		if _, ok := storedIdea(t, hn.store, got.ID); !ok {
			t.Errorf("%s: idea %d not stored", who, got.ID)
		}
	}
	// A mixed-case identity is stored lower-cased.
	got := createIdea(t, hn, "Viewer@X.Y", id, body(ideaBase()))
	if got.AuthorEmail == nil || *got.AuthorEmail != pViewer {
		t.Errorf("author %v, want %s", got.AuthorEmail, pViewer)
	}
}

func TestIdeaCreateTrimsAndAcceptsEveryAttachment(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	item := seedFood(hn.store, id, "Dinner", "2027-03-02", 1)
	tid := seedType(hn.store, id, "Sauna", 1)

	got := createIdea(t, hn, pViewer, id, body(ideaBase(), "title", "  Tapas  ", "note", del))
	if got.Title != "Tapas" || got.Note != "" {
		t.Errorf("trim/absent note: %+v", got)
	}
	day := createIdea(t, hn, pViewer, id, body(ideaBase(), "day", "2027-03-10"))
	if day.Day == nil || *day.Day != "2027-03-10" || day.ItemID != nil {
		t.Errorf("day idea %+v", day)
	}
	onItem := createIdea(t, hn, pViewer, id, body(ideaBase(), "item_id", item))
	if onItem.ItemID == nil || *onItem.ItemID != item || onItem.Day != nil {
		t.Errorf("item idea %+v", onItem)
	}
	custom := createIdea(t, hn, pViewer, id, body(ideaBase(), "type", "custom", "custom_type_id", tid))
	if custom.Type != "custom" || custom.CustomTypeID == nil || *custom.CustomTypeID != tid {
		t.Errorf("custom idea %+v", custom)
	}
	// A null item_id next to a day is one attachment, not two.
	mixed := createIdea(t, hn, pViewer, id, body(ideaBase(), "item_id", nil, "day", "2027-03-05"))
	if mixed.Day == nil || *mixed.Day != "2027-03-05" || mixed.ItemID != nil {
		t.Errorf("null item with a day %+v", mixed)
	}
	// JSON null reads as absent, so a GET body round-trips.
	nulls := createIdea(t, hn, pViewer, id, body(ideaBase(), "item_id", nil, "day", nil, "custom_type_id", nil))
	if nulls.ItemID != nil || nulls.Day != nil {
		t.Errorf("null attachment %+v", nulls)
	}
	for _, typ := range []string{"food", "activity", "rest", "explore"} {
		if g := createIdea(t, hn, pViewer, id, body(ideaBase(), "type", typ)); g.Type != typ {
			t.Errorf("type %s stored as %s", typ, g.Type)
		}
	}
}

func TestIdeaValidation(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	other := seedLong(hn.store)
	foreignItem := seedFood(hn.store, other, "Elsewhere", "2027-03-02", 1)
	goneItem := seedFood(hn.store, id, "Gone", "2027-03-02", 1)
	hn.store.mu.Lock()
	hn.store.items = hn.store.items[:len(hn.store.items)-1]
	hn.store.mu.Unlock()
	foreignType := seedType(hn.store, other, "Spa", 1)
	before := snapshot(hn.store)
	long := func(n int) string { return strings.Repeat("a", n) }
	for _, c := range []struct {
		name, body string
		status     int
		code       string
	}{
		{"blank title", body(ideaBase(), "title", "   "), 400, "invalid_title"},
		{"absent title", body(ideaBase(), "title", del), 400, "invalid_title"},
		{"title not a string", body(ideaBase(), "title", 5), 400, "invalid_title"},
		{"title 121 runes", body(ideaBase(), "title", long(121)), 400, "invalid_title"},
		{"title NUL", body(ideaBase(), "title", "a\u0000b"), 400, "invalid_title"},
		{"travel type", body(ideaBase(), "type", "travel"), 400, "invalid_type"},
		{"stay type", body(ideaBase(), "type", "stay"), 400, "invalid_type"},
		{"unknown type", body(ideaBase(), "type", "party"), 400, "invalid_type"},
		{"absent type", body(ideaBase(), "type", del), 400, "invalid_type"},
		{"custom without id", body(ideaBase(), "type", "custom"), 400, "invalid_type"},
		{"custom id zero", body(ideaBase(), "type", "custom", "custom_type_id", 0), 400, "invalid_type"},
		{"built-in with a custom id", body(ideaBase(), "custom_type_id", 3), 400, "invalid_type"},
		{"custom type of another trip", body(ideaBase(), "type", "custom", "custom_type_id", foreignType), 400, "invalid_type"},
		{"note 501 runes", body(ideaBase(), "note", long(501)), 400, "invalid_detail"},
		{"note not a string", body(ideaBase(), "note", 5), 400, "invalid_detail"},
		{"note NUL", body(ideaBase(), "note", "a\u0000"), 400, "invalid_detail"},
		{"both attachments", body(ideaBase(), "item_id", 1, "day", "2027-03-02"), 400, "invalid_attachment"},
		{"item id not an integer", body(ideaBase(), "item_id", "x"), 400, "invalid_attachment"},
		{"item id zero", body(ideaBase(), "item_id", 0), 400, "invalid_attachment"},
		{"malformed day", body(ideaBase(), "day", "2027-3-2"), 400, "invalid_date"},
		{"day not a string", body(ideaBase(), "day", 20270302), 400, "invalid_date"},
		{"day before the trip", body(ideaBase(), "day", "2027-02-28"), 400, "outside_trip_dates"},
		{"day after the trip", body(ideaBase(), "day", "2027-03-11"), 400, "outside_trip_dates"},
		{"item of another trip", body(ideaBase(), "item_id", foreignItem), 409, "anchor_gone"},
		{"deleted item", body(ideaBase(), "item_id", goneItem), 409, "anchor_gone"},
		{"not an object", `[]`, 400, "invalid_body"},
	} {
		wantCode(t, c.name, hn.as(pViewer, req{method: "POST", path: ideasURL(id), body: c.body}), c.status, c.code)
	}
	if snapshot(hn.store) != before {
		t.Error("a refused create changed rows")
	}
	// A day equal to either trip boundary is inside.
	for _, d := range []string{"2027-03-01", "2027-03-10"} {
		createIdea(t, hn, pViewer, id, body(ideaBase(), "day", d))
	}
}

func TestIdeaValidationPrecedence(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	// type, then title, then note, then attachment.
	all := body(ideaBase(), "type", "party", "title", "", "note", strings.Repeat("a", 501), "item_id", 1, "day", "x")
	wantCode(t, "type first", hn.as(pViewer, req{method: "POST", path: ideasURL(id), body: all}), 400, "invalid_type")
	all = body(ideaBase(), "title", "", "note", strings.Repeat("a", 501), "item_id", 1, "day", "x")
	wantCode(t, "title second", hn.as(pViewer, req{method: "POST", path: ideasURL(id), body: all}), 400, "invalid_title")
	all = body(ideaBase(), "note", strings.Repeat("a", 501), "item_id", 1, "day", "x")
	wantCode(t, "note third", hn.as(pViewer, req{method: "POST", path: ideasURL(id), body: all}), 400, "invalid_detail")
	all = body(ideaBase(), "item_id", 1, "day", "x")
	wantCode(t, "attachment fourth", hn.as(pViewer, req{method: "POST", path: ideasURL(id), body: all}), 400, "invalid_attachment")
	// A stranger is told the trip is missing before any field is read.
	wantCode(t, "stranger", hn.as(pStranger, req{method: "POST", path: ideasURL(id), body: `{}`}), 404, "trip_not_found")
}

func TestIdeaUpdateMovesBetweenItemDayAndAnytime(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	item := seedFood(hn.store, id, "Dinner", "2027-03-02", 1)
	idea := createIdea(t, hn, pViewer, id, body(ideaBase()))
	put := func(over ...any) ideaOut {
		t.Helper()
		rec := hn.as(pViewer, req{method: "PUT", path: ideaURL(id, idea.ID), body: body(ideaBase(), over...)})
		if rec.Code != 200 {
			t.Fatalf("PUT %v = %d %q", over, rec.Code, rec.Body.String())
		}
		var got ideaResp
		decode(t, rec.Body.String(), &got)
		idea = got.Idea
		return got.Idea
	}
	got := put("version", 1, "item_id", item, "title", "Moved")
	if got.ItemID == nil || *got.ItemID != item || got.Day != nil || got.Version != 2 || got.Title != "Moved" {
		t.Errorf("to item %+v", got)
	}
	got = put("version", 2, "day", "2027-03-05")
	if got.Day == nil || *got.Day != "2027-03-05" || got.ItemID != nil || got.Version != 3 {
		t.Errorf("to day %+v", got)
	}
	got = put("version", 3)
	if got.Day != nil || got.ItemID != nil || got.Version != 4 {
		t.Errorf("to Anytime %+v", got)
	}
	// The author is unchanged by an edit.
	if got.AuthorEmail == nil || *got.AuthorEmail != pViewer {
		t.Errorf("author after edit %v", got.AuthorEmail)
	}
	// A type change round-trips and the stored row matches.
	got = put("version", 4, "type", "rest", "note", "slow morning")
	stored, _ := storedIdea(t, hn.store, idea.ID)
	if stored.Type != "rest" || stored.Note != "slow morning" || stored.Version != 5 || got.Version != 5 {
		t.Errorf("stored after type change %+v", stored)
	}
}

func TestIdeaUpdateValidationAndVersion(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	other := seedLong(hn.store)
	foreignItem := seedFood(hn.store, other, "Elsewhere", "2027-03-02", 1)
	idea := seedIdeaBy(hn.store, id, pViewer, "Mine")
	before := snapshot(hn.store)
	put := func(over ...any) *httptest.ResponseRecorder {
		return hn.as(pViewer, req{method: "PUT", path: ideaURL(id, idea), body: body(ideaBase(), over...)})
	}
	for _, c := range []struct {
		name   string
		over   []any
		status int
		code   string
	}{
		{"missing version", nil, 400, "invalid_version"},
		{"version zero", []any{"version", 0}, 400, "invalid_version"},
		{"version string", []any{"version", "1"}, 400, "invalid_version"},
		{"version fraction", []any{"version", 1.5}, 400, "invalid_version"},
		{"blank title", []any{"version", 1, "title", ""}, 400, "invalid_title"},
		{"both attachments", []any{"version", 1, "item_id", 1, "day", "2027-03-02"}, 400, "invalid_attachment"},
		{"day outside", []any{"version", 1, "day", "2027-04-01"}, 400, "outside_trip_dates"},
		{"foreign item", []any{"version", 1, "item_id", foreignItem}, 409, "anchor_gone"},
	} {
		wantCode(t, c.name, put(c.over...), c.status, c.code)
	}
	if snapshot(hn.store) != before {
		t.Error("a refused update changed rows")
	}
	// An invalid body beats a stale version; a stale version beats outside_trip_dates and anchor_gone.
	wantCode(t, "invalid beats stale", put("version", 9, "title", ""), 400, "invalid_title")
	wantCode(t, "stale beats day rule", put("version", 9, "day", "2027-04-01"), 409, "version_conflict")
	wantCode(t, "stale beats anchor", put("version", 9, "item_id", foreignItem), 409, "version_conflict")
}
