package app

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

func wantItemInChoice(t *testing.T, err error, titles ...string) {
	t.Helper()
	var ic *itemInChoiceError
	if !errors.As(err, &ic) {
		t.Fatalf("err = %v, want item_in_choice", err)
	}
	if !slices.Equal(ic.titles, titles) {
		t.Fatalf("titles = %v, want %v", ic.titles, titles)
	}
}

func itemMark(st *fakeStore, trip, item int64, email string) {
	st.seedMark(db.Mark{TripID: trip, Email: email, ItemID: pgInt8(item)})
}

func TestUpdateItemInChoiceRefusesLeavingTheSlot(t *testing.T) {
	hn := newHarness(t)
	ctx := context.Background()
	st := hn.store
	trip := seedLong(st)
	afternoon := seedPlan(st, trip, "Lunch", "2027-03-02", "", 13, 0)
	other := seedPlan(st, trip, "Museum", "2027-03-02", "afternoon", -1, 0)
	anytime := seedPlan(st, trip, "Wander", "2027-03-02", "", -1, 0)
	anytimeMate := seedPlan(st, trip, "Stroll", "2027-03-02", "", -1, 0)
	st.seedChoice(db.Choice{TripID: trip}, afternoon, other)
	st.seedChoice(db.Choice{TripID: trip}, anytime, anytimeMate)

	cases := []struct {
		name string
		id   int64
		body string
	}{
		{"another day", afternoon, body(food(), "title", "Lunch", "start_date", "2027-03-03", "start_time", "13:00", "version", 1)},
		{"time across 12:00", afternoon, body(food(), "title", "Lunch", "start_time", "11:30", "version", 1)},
		{"time across 17:00", afternoon, body(food(), "title", "Lunch", "start_time", "17:00", "version", 1)},
		{"slot to another part", afternoon, body(food(), "title", "Lunch", "slot", "evening", "version", 1)},
		{"any-time to a slot", anytime, body(food(), "title", "Wander", "slot", "morning", "version", 1)},
		{"to stay", anytime, body(stay(), "title", "Wander", "version", 1)},
		{"to travel", anytime, body(travel(), "title", "Wander", "start_date", "2027-03-02", "version", 1)},
	}
	for _, c := range cases {
		before := storedItem(t, st, c.id)
		_, err := hn.srv.Items.UpdateItem(ctx, pEditor, trip, c.id, itemReq(c.body))
		var ic *itemInChoiceError
		if !errors.As(err, &ic) {
			t.Fatalf("%s: err = %v, want item_in_choice", c.name, err)
		}
		if after := storedItem(t, st, c.id); after.Version != before.Version || after.Title != before.Title ||
			!after.StartDate.Time.Equal(before.StartDate.Time) || after.Type != before.Type {
			t.Errorf("%s: row changed: %+v -> %+v", c.name, before, after)
		}
	}
	_, err := hn.srv.Items.UpdateItem(ctx, pEditor, trip, afternoon, itemReq(body(food(), "title", "Lunch", "start_time", "11:30", "version", 1)))
	wantItemInChoice(t, err, "Museum")
}

func TestUpdateItemInChoiceAllowsEditsWithinTheSlot(t *testing.T) {
	hn := newHarness(t)
	ctx := context.Background()
	st := hn.store
	trip := seedLong(st)
	lunch := seedPlan(st, trip, "Lunch", "2027-03-02", "", 13, 0)
	other := seedPlan(st, trip, "Museum", "2027-03-02", "afternoon", -1, 0)
	st.seedChoice(db.Choice{TripID: trip}, lunch, other)

	it, err := hn.srv.Items.UpdateItem(ctx, pEditor, trip, lunch, itemReq(body(food(), "title", "Late lunch", "start_time", "16:59", "version", 1)))
	if err != nil || it.Title != "Late lunch" {
		t.Fatalf("title and time within the part: %v %+v", err, it)
	}
	// A time to a slot switch inside the same part of day.
	it, err = hn.srv.Items.UpdateItem(ctx, pEditor, trip, lunch, itemReq(body(food(), "title", "Late lunch", "slot", "afternoon", "version", it.Version)))
	if err != nil || partOfDay(it) != "afternoon" || it.StartDate.Time.Format(dateLayout) != "2027-03-02" {
		t.Fatalf("time to slot switch: %v %+v", err, it)
	}
}

func TestUpdateItemInDegenerateChoiceAllowsATitleEditOfAStay(t *testing.T) {
	hn := newHarness(t)
	st := hn.store
	trip := seedLong(st)
	hotel := st.seedItem(db.Item{TripID: trip, Type: "stay", Title: "Hotel", StartDate: dateOf("2027-03-02"), EndDate: dateOf("2027-03-04"),
		TimeZone: "UTC", Version: 1})
	mate := seedPlan(st, trip, "Stroll", "2027-03-02", "", -1, 0)
	st.seedChoice(db.Choice{TripID: trip}, hotel, mate)
	it, err := hn.srv.Items.UpdateItem(context.Background(), pEditor, trip, hotel, itemReq(body(stay(), "title", "Hotel 2", "version", 1)))
	if err != nil || it.Title != "Hotel 2" {
		t.Fatalf("title edit of a stay in a degenerate choice: %v %+v", err, it)
	}
}

func TestDeleteItemFromTwoOptionChoiceDissolvesIt(t *testing.T) {
	hn := newHarness(t)
	st := hn.store
	trip := seedLong(st)
	a := seedPlan(st, trip, "A", "2027-03-02", "morning", -1, 0)
	b := seedPlan(st, trip, "B", "2027-03-02", "morning", -1, 0)
	st.seedChoice(db.Choice{TripID: trip}, a, b)
	itemMark(st, trip, a, pViewer)
	itemMark(st, trip, b, pViewer)
	itemMark(st, trip, b, pEditor)

	if err := hn.srv.Items.DeleteItem(context.Background(), pEditor, trip, a, itemReq(`{"version":1}`)); err != nil {
		t.Fatal(err)
	}
	if len(st.choiceRows()) != 0 || len(st.optionRows()) != 0 || len(st.markRows()) != 0 {
		t.Fatalf("choices %d, options %d, marks %d, want all 0", len(st.choiceRows()), len(st.optionRows()), len(st.markRows()))
	}
	if got := storedItem(t, st, b); got.Version != 1 {
		t.Fatalf("remaining plan version = %d, want 1", got.Version)
	}
	if _, err := hn.srv.Items.UpdateItem(context.Background(), pEditor, trip, b, itemReq(body(food(), "title", "B2", "slot", "morning", "version", 1))); err != nil {
		t.Fatalf("a version read before still saves: %v", err)
	}
}

func TestDeleteItemFromThreeOptionChoiceBumpsTheVersion(t *testing.T) {
	hn := newHarness(t)
	st := hn.store
	trip := seedLong(st)
	a := seedPlan(st, trip, "A", "2027-03-02", "morning", -1, 0)
	b := seedPlan(st, trip, "B", "2027-03-02", "morning", -1, 0)
	c := seedPlan(st, trip, "C", "2027-03-02", "morning", -1, 0)
	choice := st.seedChoice(db.Choice{TripID: trip}, a, b, c)
	itemMark(st, trip, a, pViewer)
	itemMark(st, trip, b, pViewer)
	itemMark(st, trip, c, pEditor)

	if err := hn.srv.Items.DeleteItem(context.Background(), pEditor, trip, a, itemReq(`{"version":1}`)); err != nil {
		t.Fatal(err)
	}
	rows := st.choiceRows()
	if len(rows) != 1 || rows[0].ID != choice || rows[0].Version != 2 {
		t.Fatalf("choices = %+v, want one at version 2", rows)
	}
	if len(st.optionRows()) != 2 || len(st.markRows()) != 2 {
		t.Fatalf("options %d, marks %d, want 2 and 2", len(st.optionRows()), len(st.markRows()))
	}
}

func TestUndoAddToPlanRefusedInAChoice(t *testing.T) {
	hn := newHarness(t)
	ctx := context.Background()
	st := hn.store
	trip := seedLong(st)
	idea := seedIdeaBy(st, trip, pViewer, "Tapas")
	it, _, err := hn.srv.Ideas.AddToPlan(ctx, pOwner, trip, idea, addReq(`{"version":1,"start_date":"2027-03-02"}`))
	if err != nil {
		t.Fatal(err)
	}
	mate := seedPlan(st, trip, "Stroll", "2027-03-02", "", -1, 0)
	st.seedChoice(db.Choice{TripID: trip}, it.ID, mate)

	if _, err := hn.srv.Ideas.UndoAddToPlan(ctx, pOwner, trip, it.ID); !errors.Is(err, errUndoInChoice) {
		t.Fatalf("undo = %v, want undo_in_choice", err)
	}
	if len(tripItems(st, trip)) != 2 || len(tripConversions(st, trip)) != 1 || len(st.choiceRows()) != 1 || len(st.optionRows()) != 2 {
		t.Fatalf("state changed after the refusal")
	}
	if _, err := hn.srv.Ideas.UndoAddToPlan(ctx, pOwner, trip, 9999); !errors.Is(err, errItemGone) {
		t.Fatalf("missing item = %v, want gone first", err)
	}
}

func TestAddToPlanReportsClearedMarks(t *testing.T) {
	hn := newHarness(t)
	ctx := context.Background()
	st := hn.store
	trip := seedLong(st)

	none := seedIdeaBy(st, trip, pViewer, "None")
	_, cleared, err := hn.srv.Ideas.AddToPlan(ctx, pOwner, trip, none, addReq(`{"version":1,"start_date":"2027-03-02"}`))
	if err != nil || cleared != 0 {
		t.Fatalf("no marks: cleared %d err %v", cleared, err)
	}

	marked := seedIdeaBy(st, trip, pViewer, "Marked")
	st.seedMark(db.Mark{TripID: trip, Email: pViewer, IdeaID: pgInt8(marked)})
	st.seedMark(db.Mark{TripID: trip, Email: pEditor, IdeaID: pgInt8(marked)})
	st.seedMark(db.Mark{TripID: trip, Email: "former@x.y", IdeaID: pgInt8(marked)})
	_, cleared, err = hn.srv.Ideas.AddToPlan(ctx, pOwner, trip, marked, addReq(`{"version":1,"start_date":"2027-03-02"}`))
	if err != nil || cleared != 2 {
		t.Fatalf("two members and a non-member: cleared %d err %v, want 2", cleared, err)
	}
	if len(st.markRows()) != 0 {
		t.Fatalf("marks left = %d, want 0", len(st.markRows()))
	}
}
