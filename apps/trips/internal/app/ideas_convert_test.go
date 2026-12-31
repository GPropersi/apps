package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// ---- helpers ---------------------------------------------------------------------------------------------------------------

func addToPlanURL(tripID, ideaID int64) string { return ideaURL(tripID, ideaID) + "/add-to-plan" }

func undoURL(tripID, itemID int64) string {
	return fmt.Sprintf("%s/items/%d/undo-add-to-plan", tripURL(tripID), itemID)
}

func addToPlan(hn *harness, who string, tripID, ideaID int64, b string) *httptest.ResponseRecorder {
	return hn.as(who, req{method: "POST", path: addToPlanURL(tripID, ideaID), body: b})
}

func undoAdd(hn *harness, who string, tripID, itemID int64) *httptest.ResponseRecorder {
	return hn.as(who, req{method: "POST", path: undoURL(tripID, itemID), body: `{}`})
}

func seedDayIdea(st *fakeStore, tripID int64, author, title, day string) int64 {
	return st.seedIdea(db.Idea{TripID: tripID, Type: "food", Title: title, Note: "n", Day: dateOf(day), Version: 1,
		AuthorEmail: pgtype.Text{String: author, Valid: author != ""}})
}

func seedItemIdea(st *fakeStore, tripID, itemID int64, author, title string) int64 {
	return st.seedIdea(db.Idea{TripID: tripID, Type: "activity", Title: title, ItemID: pgInt8(itemID), Version: 3,
		AuthorEmail: pgtype.Text{String: author, Valid: author != ""}})
}

func convertOK(t *testing.T, hn *harness, who string, tripID, ideaID int64, b string) itemOut {
	t.Helper()
	rec := addToPlan(hn, who, tripID, ideaID, b)
	if rec.Code != 201 {
		t.Fatalf("add to plan %s = %d %q", b, rec.Code, rec.Body.String())
	}
	var got itemResp
	decode(t, rec.Body.String(), &got)
	return got.Item
}

func tripItems(st *fakeStore, tripID int64) []db.Item {
	var out []db.Item
	for _, it := range st.itemRows() {
		if it.TripID == tripID {
			out = append(out, it)
		}
	}
	return out
}

func tripConversions(st *fakeStore, tripID int64) []db.IdeaConversion {
	var out []db.IdeaConversion
	for _, c := range st.conversionRows() {
		if c.TripID == tripID {
			out = append(out, c)
		}
	}
	return out
}

func ideaIDs(st *fakeStore, tripID int64) []int64 {
	var out []int64
	for _, i := range st.ideaRows() {
		if i.TripID == tripID {
			out = append(out, i.ID)
		}
	}
	return out
}

// ---- conversion ------------------------------------------------------------------------------------------------------------

func TestAddToPlanAnytimeIdeaThenUndo(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	idea := seedIdeaBy(hn.store, id, pViewer, "Tapas")
	it := convertOK(t, hn, pEditor, id, idea, `{"version":1,"start_date":"2027-03-04","slot":"evening"}`)
	if it.Type != "food" || it.Title != "Tapas" || it.StartDate != "2027-03-04" || it.Slot == nil || *it.Slot != "evening" ||
		it.TimeZone != "Europe/Lisbon" || it.StartTime != nil || it.Version != 1 {
		t.Fatalf("item %+v", it)
	}
	if len(ideaIDs(hn.store, id)) != 0 {
		t.Fatal("the idea is still there")
	}
	conv := hn.store.conversionRows()
	if len(conv) != 1 || conv[0].ItemID != it.ID || conv[0].ItemVersion != 1 || conv[0].IdeaID != idea || conv[0].IdeaVersion != 1 ||
		!conv[0].WasAnytime || !conv[0].AuthorEmail.Valid || conv[0].AuthorEmail.String != pViewer {
		t.Fatalf("conversion record %+v", conv)
	}

	rec := undoAdd(hn, pOwner, id, it.ID)
	if rec.Code != 200 {
		t.Fatalf("undo = %d %q", rec.Code, rec.Body.String())
	}
	var got ideaResp
	decode(t, rec.Body.String(), &got)
	if got.Idea.ID != idea || got.Idea.Version != 2 || got.Idea.Title != "Tapas" || got.Idea.ItemID != nil || got.Idea.Day != nil ||
		got.Idea.AuthorEmail == nil || *got.Idea.AuthorEmail != pViewer || !got.Idea.CanEdit {
		t.Fatalf("restored idea %+v", got.Idea)
	}
	if len(hn.store.itemRows()) != 0 || len(hn.store.conversionRows()) != 0 {
		t.Fatalf("items %v, records %v after Undo", hn.store.itemRows(), hn.store.conversionRows())
	}
	// The restored idea converts again, and a second Undo restores it a second time.
	it2 := convertOK(t, hn, pOwner, id, idea, `{"version":2,"start_date":"2027-03-05"}`)
	if it2.Slot != nil {
		t.Errorf("no slot sent, item has %v", *it2.Slot)
	}
	if rec := undoAdd(hn, pOwner, id, it2.ID); rec.Code != 200 {
		t.Fatalf("second undo = %d %q", rec.Code, rec.Body.String())
	}
}

func TestAddToPlanDayIdeaLandsOnItsDay(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	idea := seedDayIdea(hn.store, id, pViewer, "Wine", "2027-03-06")
	it := convertOK(t, hn, pEditor, id, idea, `{"version":1}`)
	if it.StartDate != "2027-03-06" || it.Slot != nil || it.TimeZone != "Europe/Lisbon" || it.Notes != "n" || it.Title != "Wine" {
		t.Fatalf("item %+v", it)
	}
	// Undo puts it back on the day.
	rec := undoAdd(hn, pEditor, id, it.ID)
	var got ideaResp
	decode(t, rec.Body.String(), &got)
	if rec.Code != 200 || got.Idea.Day == nil || *got.Idea.Day != "2027-03-06" || got.Idea.ItemID != nil {
		t.Fatalf("undo = %d %q", rec.Code, rec.Body.String())
	}
}

func TestAddToPlanItemIdeaTakesTheAnchorsDaySlotAndZone(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	anchor := hn.store.seedItem(db.Item{TripID: id, Type: "food", Title: "Dinner", StartDate: dateOf("2027-03-02"),
		Slot: pgtype.Text{String: "afternoon", Valid: true}, TimeZone: "America/New_York", Version: 1})
	idea := seedItemIdea(hn.store, id, anchor, pViewer, "Dessert")
	it := convertOK(t, hn, pOwner, id, idea, `{"version":3,"start_date":null,"slot":null}`)
	if it.StartDate != "2027-03-02" || it.Slot == nil || *it.Slot != "afternoon" || it.TimeZone != "America/New_York" || it.Type != "activity" {
		t.Fatalf("item %+v", it)
	}
	if conv := hn.store.conversionRows(); len(conv) != 1 || !conv[0].AnchorItemID.Valid || conv[0].AnchorItemID.Int64 != anchor {
		t.Fatalf("record %+v", conv)
	}
	// An anchor with no slot gives an item with no slot.
	bare := hn.store.seedItem(db.Item{TripID: id, Type: "stay", Title: "Hotel", StartDate: dateOf("2027-03-03"), EndDate: dateOf("2027-03-05"),
		TimeZone: "Europe/Lisbon", Version: 1})
	idea2 := seedItemIdea(hn.store, id, bare, pViewer, "Pool")
	it2 := convertOK(t, hn, pOwner, id, idea2, `{"version":3}`)
	if it2.StartDate != "2027-03-03" || it2.Slot != nil || it2.TimeZone != "Europe/Lisbon" {
		t.Fatalf("item %+v", it2)
	}
}

func TestAddToPlanRefusals(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	anytime := seedIdeaBy(hn.store, id, pViewer, "A")
	day := seedDayIdea(hn.store, id, pViewer, "D", "2027-03-02")
	onItem := seedItemIdea(hn.store, id, seedFood(hn.store, id, "Dinner", "2027-03-02", 1), pViewer, "I")
	cases := []struct {
		label   string
		who     string
		idea    int64
		body    string
		status  int
		code    string
		ideaURL string
	}{
		{"viewer", pViewer, anytime, `{"version":1,"start_date":"2027-03-02"}`, 403, "role_denied", ""},
		{"unknown role", pOdd, anytime, `{"version":1,"start_date":"2027-03-02"}`, 403, "role_denied", ""},
		{"no version", pEditor, anytime, `{"start_date":"2027-03-02"}`, 400, "invalid_version", ""},
		{"bad version", pEditor, anytime, `{"version":"1","start_date":"2027-03-02"}`, 400, "invalid_version", ""},
		{"anytime without a date", pEditor, anytime, `{"version":1}`, 400, "invalid_date", ""},
		{"anytime null date", pEditor, anytime, `{"version":1,"start_date":null}`, 400, "invalid_date", ""},
		{"anytime malformed date", pEditor, anytime, `{"version":1,"start_date":"2027-3-2"}`, 400, "invalid_date", ""},
		{"anytime wrong-type date", pEditor, anytime, `{"version":1,"start_date":5}`, 400, "invalid_date", ""},
		{"anytime bad slot", pEditor, anytime, `{"version":1,"start_date":"2027-03-02","slot":"noon"}`, 400, "invalid_slot", ""},
		{"anytime wrong-type slot", pEditor, anytime, `{"version":1,"start_date":"2027-03-02","slot":5}`, 400, "invalid_slot", ""},
		{"anytime outside the trip", pEditor, anytime, `{"version":1,"start_date":"2027-04-02"}`, 400, "outside_trip_dates", ""},
		{"day idea with a date", pEditor, day, `{"version":1,"start_date":"2027-03-03"}`, 400, "invalid_attachment", ""},
		{"day idea with a slot", pEditor, day, `{"version":1,"slot":"morning"}`, 400, "invalid_attachment", ""},
		{"item idea with a date", pEditor, onItem, `{"version":3,"start_date":"2027-03-03"}`, 400, "invalid_attachment", ""},
		{"item idea with a slot", pEditor, onItem, `{"version":3,"slot":"morning"}`, 400, "invalid_attachment", ""},
		{"stale version", pEditor, anytime, `{"version":9,"start_date":"2027-03-02"}`, 409, "version_conflict", ""},
		{"missing idea", pEditor, 9999, `{"version":1,"start_date":"2027-03-02"}`, 410, "item_gone", ""},
		{"not an object", pEditor, anytime, `[]`, 400, "invalid_body", ""},
	}
	for _, c := range cases {
		before := snapshot(hn.store)
		rec := addToPlan(hn, c.who, id, c.idea, c.body)
		wantCode(t, c.label, rec, c.status, c.code)
		if snapshot(hn.store) != before {
			t.Errorf("%s changed rows", c.label)
		}
	}
	// The stale answer carries the current idea.
	rec := addToPlan(hn, pEditor, id, anytime, `{"version":9,"start_date":"2027-03-02"}`)
	var got ideaConflictResp
	decode(t, rec.Body.String(), &got)
	if got.Current.ID != anytime || got.Current.Version != 1 {
		t.Errorf("conflict current %+v", got.Current)
	}
	// A stranger is told the trip does not exist.
	wantCode(t, "stranger", addToPlan(hn, pStranger, id, anytime, `{"version":1,"start_date":"2027-03-02"}`), 404, "trip_not_found")
}

func TestAddToPlanAtTheItemCapIsRefusedAndKeepsTheIdea(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	for i := 0; i < maxItemsPerTrip; i++ {
		seedFood(hn.store, id, "x", "2027-03-02", 1)
	}
	idea := seedIdeaBy(hn.store, id, pViewer, "A")
	before := snapshot(hn.store)
	wantCode(t, "cap", addToPlan(hn, pOwner, id, idea, `{"version":1,"start_date":"2027-03-02"}`), 409, "too_many_items")
	if snapshot(hn.store) != before {
		t.Error("the refused conversion changed rows")
	}
}

func TestAddToPlanCustomTypeIdeaKeepsItsType(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	tid := seedType(hn.store, id, "Sauna", 1)
	idea := hn.store.seedIdea(db.Idea{TripID: id, Type: "custom", CustomTypeID: pgInt8(tid), Title: "Steam", Version: 1})
	it := convertOK(t, hn, pOwner, id, idea, `{"version":1,"start_date":"2027-03-02"}`)
	if it.Type != "custom" || it.CustomTypeID == nil || *it.CustomTypeID != tid {
		t.Fatalf("item %+v", it)
	}
}

// ---- undo ------------------------------------------------------------------------------------------------------------------

func TestUndoRefusals(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	plain := seedFood(hn.store, id, "Dinner", "2027-03-02", 1)
	wantCode(t, "never converted", undoAdd(hn, pOwner, id, plain), 409, "undo_unavailable")
	wantCode(t, "missing item", undoAdd(hn, pOwner, id, 9999), 410, "item_gone")
	wantCode(t, "viewer", undoAdd(hn, pViewer, id, plain), 403, "role_denied")
	wantCode(t, "stranger", undoAdd(hn, pStranger, id, plain), 404, "trip_not_found")
	rec := hn.as(pOwner, req{method: "POST", path: undoURL(id, plain), body: `nope`})
	wantCode(t, "bad body", rec, 400, "invalid_body")

	idea := seedIdeaBy(hn.store, id, pViewer, "A")
	it := convertOK(t, hn, pOwner, id, idea, `{"version":1,"start_date":"2027-03-02"}`)
	wantCode(t, "viewer on a converted item", undoAdd(hn, pViewer, id, it.ID), 403, "role_denied")

	// After any edit to the new item Undo is refused and nothing changes.
	upd := hn.as(pEditor, req{method: "PUT", path: itemURL(id, it.ID), body: body(food(), "title", "Tapas!", "version", 1)})
	if upd.Code != 200 {
		t.Fatalf("edit = %d %q", upd.Code, upd.Body.String())
	}
	before := snapshot(hn.store)
	wantCode(t, "after an edit", undoAdd(hn, pOwner, id, it.ID), 409, "undo_unavailable")
	if snapshot(hn.store) != before {
		t.Error("the refused Undo changed rows")
	}

	// After the item is deleted the answer is 410.
	del := hn.as(pEditor, req{method: "DELETE", path: itemURL(id, it.ID), body: `{"version":2}`})
	if del.Code != 204 {
		t.Fatalf("delete = %d %q", del.Code, del.Body.String())
	}
	wantCode(t, "after a delete", undoAdd(hn, pOwner, id, it.ID), 410, "item_gone")
}

func TestUndoAtTheIdeaCapIsRefusedAndChangesNothing(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	idea := seedIdeaBy(hn.store, id, pViewer, "A")
	it := convertOK(t, hn, pOwner, id, idea, `{"version":1,"start_date":"2027-03-02"}`)
	for i := 0; i < maxIdeasPerTrip; i++ {
		seedIdeaBy(hn.store, id, pViewer, "x")
	}
	before := snapshot(hn.store)
	wantCode(t, "cap", undoAdd(hn, pOwner, id, it.ID), 409, "too_many_ideas")
	if snapshot(hn.store) != before {
		t.Error("the refused Undo changed rows")
	}
}

func TestUndoReattachesIdeasAddedToTheNewItemMeanwhile(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	idea := seedIdeaBy(hn.store, id, pViewer, "A")
	it := convertOK(t, hn, pOwner, id, idea, `{"version":1,"start_date":"2027-03-07"}`)
	onItem := createIdea(t, hn, pViewer, id, body(ideaBase(), "item_id", it.ID))
	if rec := undoAdd(hn, pOwner, id, it.ID); rec.Code != 200 {
		t.Fatalf("undo = %d %q", rec.Code, rec.Body.String())
	}
	moved, ok := storedIdea(t, hn.store, onItem.ID)
	if !ok || moved.ItemID.Valid || !moved.Day.Valid || moved.Day.Time.Format("2006-01-02") != "2027-03-07" || moved.Version != 2 {
		t.Fatalf("idea attached meanwhile: %+v (found %v)", moved, ok)
	}
}

func TestUndoFallbacks(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)

	// Original anchor still there: the idea goes back onto it, with every field as it was.
	kept := hn.store.seedItem(db.Item{TripID: id, Type: "food", Title: "Lunch", StartDate: dateOf("2027-03-04"), TimeZone: "UTC", Version: 1})
	keptIdea := hn.store.seedIdea(db.Idea{TripID: id, Type: "rest", Title: "Nap", Note: "after lunch", ItemID: pgInt8(kept), Version: 2,
		AuthorEmail: pgtype.Text{String: pViewer, Valid: true}})
	keptItem := convertOK(t, hn, pOwner, id, keptIdea, `{"version":2}`)
	recKept := undoAdd(hn, pOwner, id, keptItem.ID)
	var back ideaResp
	decode(t, recKept.Body.String(), &back)
	if recKept.Code != 200 || back.Idea.ItemID == nil || *back.Idea.ItemID != kept || back.Idea.Day != nil || back.Idea.Version != 3 ||
		back.Idea.Type != "rest" || back.Idea.Note != "after lunch" || back.Idea.Title != "Nap" {
		t.Fatalf("anchor kept: %d %q", recKept.Code, recKept.Body.String())
	}

	// Original anchor item deleted: the anchor's day.
	anchor := hn.store.seedItem(db.Item{TripID: id, Type: "food", Title: "Dinner", StartDate: dateOf("2027-03-09"), TimeZone: "UTC", Version: 1})
	idea := seedItemIdea(hn.store, id, anchor, pViewer, "Dessert")
	it := convertOK(t, hn, pOwner, id, idea, `{"version":3}`)
	if rec := hn.as(pEditor, req{method: "DELETE", path: itemURL(id, anchor), body: `{"version":1}`}); rec.Code != 204 {
		t.Fatalf("delete anchor = %d %q", rec.Code, rec.Body.String())
	}
	rec := undoAdd(hn, pOwner, id, it.ID)
	var gone ideaResp
	decode(t, rec.Body.String(), &gone)
	if rec.Code != 200 || gone.Idea.ItemID != nil || gone.Idea.Day == nil || *gone.Idea.Day != "2027-03-09" || gone.Idea.Version != 4 {
		t.Fatalf("anchor gone: %d %q", rec.Code, rec.Body.String())
	}

	// The two cases below shrink the trip's dates and drop a custom type directly in the fake: the API cannot reach those
	// states (a date change and a type delete are both refused while a record still uses them), so this is the only way to
	// exercise the safety fallbacks.
	//
	// A day idea whose day left the trip's dates goes back to Anytime.
	dayIdea := seedDayIdea(hn.store, id, pViewer, "Wine", "2027-03-10")
	it2 := convertOK(t, hn, pOwner, id, dayIdea, `{"version":1}`)
	hn.store.mu.Lock()
	for k := range hn.store.trips {
		if hn.store.trips[k].ID == id {
			hn.store.trips[k].EndDate = dateOf("2027-03-08")
		}
	}
	hn.store.mu.Unlock()
	rec = undoAdd(hn, pOwner, id, it2.ID)
	var outside ideaResp
	decode(t, rec.Body.String(), &outside)
	if rec.Code != 200 || outside.Idea.ItemID != nil || outside.Idea.Day != nil || outside.Idea.Version != 2 {
		t.Fatalf("day outside the trip: %d %q", rec.Code, rec.Body.String())
	}

	// A custom type deleted since the conversion becomes explore.
	tid := seedType(hn.store, id, "Sauna", 1)
	custom := hn.store.seedIdea(db.Idea{TripID: id, Type: "custom", CustomTypeID: pgInt8(tid), Title: "Steam", Version: 1})
	it3 := convertOK(t, hn, pOwner, id, custom, `{"version":1,"start_date":"2027-03-02"}`)
	hn.store.mu.Lock()
	hn.store.customTypes = nil
	hn.store.mu.Unlock()
	rec = undoAdd(hn, pOwner, id, it3.ID)
	var typed ideaResp
	decode(t, rec.Body.String(), &typed)
	if rec.Code != 200 || typed.Idea.Type != "explore" || typed.Idea.CustomTypeID != nil {
		t.Fatalf("custom type gone: %d %q", rec.Code, rec.Body.String())
	}
}

func TestUndoKeepsACustomTypeThatStillExists(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	tid := seedType(hn.store, id, "Sauna", 1)
	idea := hn.store.seedIdea(db.Idea{TripID: id, Type: "custom", CustomTypeID: pgInt8(tid), Title: "Steam", Note: "hot", Version: 1})
	it := convertOK(t, hn, pOwner, id, idea, `{"version":1,"start_date":"2027-03-02"}`)
	rec := undoAdd(hn, pOwner, id, it.ID)
	var got ideaResp
	decode(t, rec.Body.String(), &got)
	if rec.Code != 200 || got.Idea.Type != "custom" || got.Idea.CustomTypeID == nil || *got.Idea.CustomTypeID != tid || got.Idea.Note != "hot" {
		t.Fatalf("undo = %d %q", rec.Code, rec.Body.String())
	}
}

// ---- atomicity through the HTTP path ----------------------------------------------------------------------------------------

func TestAddToPlanFailureAfterTheItemInsertLeavesNothingBehind(t *testing.T) {
	for name, inject := range map[string]func(*fakeStore){
		"conversion record insert fails": func(s *fakeStore) { s.failInsertConversion = errBoom },
		"idea delete fails":              func(s *fakeStore) { s.failDeleteIdea = errBoom },
	} {
		hn := newHarness(t)
		id := seedLong(hn.store)
		idea := seedIdeaBy(hn.store, id, pViewer, "A")
		before := snapshot(hn.store)
		inject(hn.store)
		rec := addToPlan(hn, pOwner, id, idea, `{"version":1,"start_date":"2027-03-02"}`)
		wantCode(t, name, rec, 500, "internal")
		if snapshot(hn.store) != before {
			t.Errorf("%s: a new item, a record or a changed idea was left behind", name)
		}
		if len(hn.store.itemRows()) != 0 {
			t.Errorf("%s: item left behind", name)
		}
	}
}

func TestUndoFailureAfterTheItemDeleteLeavesEverythingInPlace(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	idea := seedIdeaBy(hn.store, id, pViewer, "A")
	it := convertOK(t, hn, pOwner, id, idea, `{"version":1,"start_date":"2027-03-07"}`)
	onItem := createIdea(t, hn, pViewer, id, body(ideaBase(), "item_id", it.ID)) // would be re-attached before the failure
	before := snapshot(hn.store)
	hn.store.failInsertIdeaWithID = errBoom
	rec := undoAdd(hn, pOwner, id, it.ID)
	if rec.Code != 500 {
		t.Fatalf("undo = %d %q, want 500", rec.Code, rec.Body.String())
	}
	if snapshot(hn.store) != before {
		t.Fatal("a failed Undo changed rows")
	}
	if len(hn.store.itemRows()) != 1 || len(hn.store.conversionRows()) != 1 {
		t.Fatalf("items %v, records %v", hn.store.itemRows(), hn.store.conversionRows())
	}
	if stored, _ := storedIdea(t, hn.store, onItem.ID); !stored.ItemID.Valid || stored.ItemID.Int64 != it.ID {
		t.Fatalf("attachment changed: %+v", stored)
	}
	// With the fault gone the same Undo succeeds.
	hn.store.failInsertIdeaWithID = nil
	if rec := undoAdd(hn, pOwner, id, it.ID); rec.Code != 200 {
		t.Fatalf("retry = %d %q", rec.Code, rec.Body.String())
	}
}

func TestAddToPlanAndUndoSurfaceStoreErrors(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	idea := seedIdeaBy(hn.store, id, pViewer, "A")
	it := seedFood(hn.store, id, "Dinner", "2027-03-02", 1)
	before := snapshot(hn.store)
	hn.store.failIdeaStore = errBoom
	wantCode(t, "convert", addToPlan(hn, pOwner, id, idea, `{"version":1,"start_date":"2027-03-02"}`), 500, "internal")
	wantCode(t, "undo", undoAdd(hn, pOwner, id, it), 500, "internal")
	hn.store.failIdeaStore = nil
	if snapshot(hn.store) != before {
		t.Error("a failed write changed rows")
	}
}

// ---- races -----------------------------------------------------------------------------------------------------------------

// TestTwoConversionsOfOneIdea: the trip lock serialises them: exactly one item, one success, the other item_gone.
func TestTwoConversionsOfOneIdea(t *testing.T) {
	hn := newHarness(t)
	ctx := context.Background()
	for i := 0; i < 50; i++ {
		id := seedLong(hn.store)
		idea := seedIdeaBy(hn.store, id, pViewer, "A")
		var e1, e2 error
		runPair(
			func() {
				_, _, e1 = hn.srv.Ideas.AddToPlan(ctx, pOwner, id, idea, addReq(`{"version":1,"start_date":"2027-03-02"}`))
			},
			func() {
				_, _, e2 = hn.srv.Ideas.AddToPlan(ctx, pEditor, id, idea, addReq(`{"version":1,"start_date":"2027-03-03"}`))
			},
		)
		if (e1 == nil) == (e2 == nil) {
			t.Fatalf("iter %d: errs %v and %v, want exactly one refused", i, e1, e2)
		}
		if !errors.Is(e1, errItemGone) && !errors.Is(e2, errItemGone) {
			t.Fatalf("iter %d: refusal %v / %v, want item gone", i, e1, e2)
		}
		items := len(tripItems(hn.store, id))
		if items != 1 || len(ideaIDs(hn.store, id)) != 0 {
			t.Fatalf("iter %d: %d items, ideas %v", i, items, ideaIDs(hn.store, id))
		}
	}
}

// TestConversionRacingAnIdeaEdit: the edit lands first (the conversion is stale, 409, and no item exists) or the conversion
// lands first (the edit is item_gone). Never both applied, never an item from the old text next to an edited idea.
func TestConversionRacingAnIdeaEdit(t *testing.T) {
	hn := newHarness(t)
	ctx := context.Background()
	for i := 0; i < 50; i++ {
		id := seedLong(hn.store)
		idea := seedIdeaBy(hn.store, id, pViewer, "A")
		var convErr, editErr error
		runPair(
			func() {
				_, _, convErr = hn.srv.Ideas.AddToPlan(ctx, pOwner, id, idea, addReq(`{"version":1,"start_date":"2027-03-02"}`))
			},
			func() {
				_, editErr = hn.srv.Ideas.UpdateIdea(ctx, pOwner, id, idea, ideaReq(body(ideaBase(), "title", "Edited", "version", 1)))
			},
		)
		items := len(tripItems(hn.store, id))
		ideas := len(ideaIDs(hn.store, id))
		var rc *recordConflictError
		switch {
		case convErr == nil && errors.Is(editErr, errItemGone) && items == 1 && ideas == 0:
		case editErr == nil && errors.As(convErr, &rc) && items == 0 && ideas == 1:
		default:
			t.Fatalf("iter %d: convert err %v, edit err %v, %d items, %d ideas", i, convErr, editErr, items, ideas)
		}
	}
}

// TestUndoRacingAnItemEdit: Undo wins (the edit is item_gone) or the edit wins (Undo is undo_unavailable and the item and
// its record stay). Never both applied.
func TestUndoRacingAnItemEdit(t *testing.T) {
	hn := newHarness(t)
	ctx := context.Background()
	for i := 0; i < 50; i++ {
		id := seedLong(hn.store)
		idea := seedIdeaBy(hn.store, id, pViewer, "A")
		it, _, err := hn.srv.Ideas.AddToPlan(ctx, pOwner, id, idea, addReq(`{"version":1,"start_date":"2027-03-02"}`))
		if err != nil {
			t.Fatalf("iter %d: convert: %v", i, err)
		}
		var undoErr, editErr error
		runPair(
			func() { _, undoErr = hn.srv.Ideas.UndoAddToPlan(ctx, pOwner, id, it.ID) },
			func() {
				_, editErr = hn.srv.Items.UpdateItem(ctx, pEditor, id, it.ID, itemReq(body(food(), "title", "Tapas!", "version", 1)))
			},
		)
		items, records, ideas := len(tripItems(hn.store, id)), len(tripConversions(hn.store, id)), len(ideaIDs(hn.store, id))
		switch {
		case undoErr == nil && errors.Is(editErr, errItemGone) && items == 0 && records == 0 && ideas == 1:
		case editErr == nil && errors.Is(undoErr, errUndoUnavailable) && items == 1 && records == 1 && ideas == 0:
		default:
			t.Fatalf("iter %d: undo err %v, edit err %v, %d items, %d records, %d ideas", i, undoErr, editErr, items, records, ideas)
		}
	}
}

func addReq(b string) addToPlanRequest {
	var r addToPlanRequest
	if err := json.Unmarshal([]byte(b), &r); err != nil {
		panic(err)
	}
	return r
}
