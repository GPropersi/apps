package app

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

func newChoiceSvc(t *testing.T) (*choiceService, *fakeStore) {
	h := newHarness(t)
	return h.srv.Choices, h.store
}

// seedPlan stores a food plan on date: with a slot, or a start time (hour:minute), or neither.
func seedPlan(st *fakeStore, trip int64, title, date, slot string, hour, minute int64) int64 {
	it := db.Item{TripID: trip, Type: "food", Title: title, StartDate: dateOf(date), TimeZone: "UTC", Version: 1}
	if slot != "" {
		it.Slot = textOf(slot)
	}
	if hour >= 0 {
		it.StartTime = tmOf(hour, minute)
	}
	return st.seedItem(it)
}

func idsReq(version int, ids ...int64) choiceRequest {
	if ids == nil {
		ids = []int64{}
	}
	r := choiceRequest{ItemIDs: rawJSON(mustJSON(ids))}
	if version > 0 {
		r.Version = rawJSON(fmt.Sprint(version))
	}
	return r
}

func wantOptionError(t *testing.T, err error, code string, ids ...int64) {
	t.Helper()
	var oe *optionIDsError
	if !errors.As(err, &oe) || oe.code != code {
		t.Fatalf("err = %v, want %s", err, code)
	}
	got := slices.Clone(oe.ids)
	slices.Sort(got)
	slices.Sort(ids)
	if !slices.Equal(got, ids) {
		t.Fatalf("%s ids = %v, want %v", code, got, ids)
	}
}

func wantValidation(t *testing.T, err error, code string) {
	t.Helper()
	var ve *validationError
	if !errors.As(err, &ve) || ve.code != code {
		t.Fatalf("err = %v, want validation %s", err, code)
	}
}

func TestPartOfDayTable(t *testing.T) {
	cases := []struct {
		name string
		it   db.Item
		want string
	}{
		{"11:59", db.Item{StartTime: tmOf(11, 59)}, "morning"},
		{"00:00", db.Item{StartTime: tmOf(0, 0)}, "morning"},
		{"12:00", db.Item{StartTime: tmOf(12, 0)}, "afternoon"},
		{"16:59", db.Item{StartTime: tmOf(16, 59)}, "afternoon"},
		{"17:00", db.Item{StartTime: tmOf(17, 0)}, "evening"},
		{"23:59", db.Item{StartTime: tmOf(23, 59)}, "evening"},
		{"slot wins over time", db.Item{Slot: textOf("evening"), StartTime: tmOf(9, 0)}, "evening"},
		{"slot morning", db.Item{Slot: textOf("morning")}, "morning"},
		{"neither", db.Item{}, "any"},
		{"unknown slot fails closed", db.Item{Slot: textOf("night")}, "any"},
	}
	for _, c := range cases {
		if got := partOfDay(c.it); got != c.want {
			t.Errorf("%s: partOfDay = %q, want %q", c.name, got, c.want)
		}
	}
}

func TestCreateChoiceGroupsAndOrdersByTimeline(t *testing.T) {
	s, st := newChoiceSvc(t)
	trip := seedLong(st)
	// Afternoon: a slot plan sorts at 13:00*2+1, so a 12:30 timed plan precedes it and a 15:00 one follows.
	late := seedPlan(st, trip, "Late", "2027-03-02", "", 15, 0)
	slot := seedPlan(st, trip, "Slot", "2027-03-02", "afternoon", -1, 0)
	early := seedPlan(st, trip, "Early", "2027-03-02", "", 12, 30)
	before := map[int64]int64{late: 1, slot: 1, early: 1}
	res, err := s.CreateChoice(context.Background(), pEditor, trip, idsReq(0, late, slot, early))
	if err != nil {
		t.Fatal(err)
	}
	if res.Choice.Version != 1 || !slices.Equal(res.ItemIDs, []int64{early, slot, late}) {
		t.Fatalf("result = v%d %v, want v1 %v", res.Choice.Version, res.ItemIDs, []int64{early, slot, late})
	}
	for id, v := range before {
		if got := storedItem(t, st, id).Version; got != v {
			t.Errorf("item %d version %d, want %d", id, got, v)
		}
	}
	if len(st.optionRows()) != 3 {
		t.Fatalf("option rows = %d", len(st.optionRows()))
	}
}

func TestCreateChoiceFailureCodes(t *testing.T) {
	s, st := newChoiceSvc(t)
	ctx := context.Background()
	trip := seedLong(st)
	other := seedLong(st)
	a := seedPlan(st, trip, "A", "2027-03-02", "morning", -1, 0)
	b := seedPlan(st, trip, "B", "2027-03-02", "", 9, 0)
	otherDay := seedPlan(st, trip, "OtherDay", "2027-03-03", "morning", -1, 0)
	otherPart := seedPlan(st, trip, "Evening", "2027-03-02", "evening", -1, 0)
	anytime := seedPlan(st, trip, "Anytime", "2027-03-02", "", -1, 0)
	stayID := st.seedItem(db.Item{TripID: trip, Type: "stay", Title: "Hotel", StartDate: dateOf("2027-03-02"), EndDate: dateOf("2027-03-04"), TimeZone: "UTC", Version: 1})
	travelID := st.seedItem(db.Item{TripID: trip, Type: "travel", Title: "Train", StartDate: dateOf("2027-03-02"), TimeZone: "UTC", Version: 1})
	foreign := seedPlan(st, other, "Foreign", "2027-03-02", "morning", -1, 0)
	x1 := seedPlan(st, trip, "X1", "2027-03-04", "morning", -1, 0)
	x2 := seedPlan(st, trip, "X2", "2027-03-04", "morning", -1, 0)
	y1 := seedPlan(st, trip, "Y1", "2027-03-04", "morning", -1, 0)
	y2 := seedPlan(st, trip, "Y2", "2027-03-04", "morning", -1, 0)
	st.seedChoice(db.Choice{TripID: trip}, x1, x2)
	st.seedChoice(db.Choice{TripID: trip}, y1, y2)

	for _, raw := range map[string]string{"absent": "", "not an array": `"1"`, "null": `null`, "strings": `["1","2"]`, "float": `[1.5,2]`,
		"zero": `[0,1]`, "negative": `[-1,2]`, "duplicates": `[1,1]`, "object element": `[{},1]`} {
		req := choiceRequest{}
		if raw != "" {
			req.ItemIDs = rawJSON(raw)
		}
		_, err := s.CreateChoice(ctx, pOwner, trip, req)
		wantValidation(t, err, "invalid_options")
	}
	if _, err := s.CreateChoice(ctx, pOwner, trip, idsReq(0, a)); !errors.Is(err, errTooFewOptions) {
		t.Errorf("one option = %v", err)
	}
	if _, err := s.CreateChoice(ctx, pOwner, trip, idsReq(0)); !errors.Is(err, errTooFewOptions) {
		t.Errorf("no options = %v", err)
	}
	if _, err := s.CreateChoice(ctx, pOwner, trip, idsReq(0, 1, 2, 3, 4, 5, 6, 7)); !errors.Is(err, errTooManyOptions) {
		t.Errorf("seven options = %v", err)
	}

	_, err := s.CreateChoice(ctx, pOwner, trip, idsReq(0, a, 99001, 99002, foreign))
	wantOptionError(t, err, "option_gone", 99001, 99002, foreign)
	_, err = s.CreateChoice(ctx, pOwner, trip, idsReq(0, a, stayID, travelID, 99001))
	wantOptionError(t, err, "option_gone", 99001) // existence is checked before type
	_, err = s.CreateChoice(ctx, pOwner, trip, idsReq(0, a, stayID, travelID))
	wantOptionError(t, err, "option_type", stayID, travelID)
	// Two different choices: every offending id is listed together, and it beats togetherness.
	_, err = s.CreateChoice(ctx, pOwner, trip, idsReq(0, x1, y2, otherDay))
	wantOptionError(t, err, "item_in_choice", x1, y2)
	for name, ids := range map[string][]int64{"another day": {a, otherDay}, "another part": {a, otherPart}, "any time with timed": {a, anytime}} {
		if _, err := s.CreateChoice(ctx, pOwner, trip, idsReq(0, ids...)); !errors.Is(err, errOptionsNotTogether) {
			t.Errorf("%s = %v, want options_not_together", name, err)
		}
	}
	// A slot plan and a timed plan of the same part of day are together.
	if _, err := s.CreateChoice(ctx, pOwner, trip, idsReq(0, a, b)); err != nil {
		t.Fatalf("slot + timed same part: %v", err)
	}
	if len(st.choiceRows()) != 3 {
		t.Fatalf("failed creates left rows: %d choices", len(st.choiceRows()))
	}
}

func TestChoiceAnyTimePlansGroupWithEachOther(t *testing.T) {
	s, st := newChoiceSvc(t)
	trip := seedLong(st)
	a := seedPlan(st, trip, "A", "2027-03-02", "", -1, 0)
	b := seedPlan(st, trip, "B", "2027-03-02", "", -1, 0)
	res, err := s.CreateChoice(context.Background(), pOwner, trip, idsReq(0, b, a))
	if err != nil || !slices.Equal(res.ItemIDs, []int64{a, b}) {
		t.Fatalf("any-time group = %v, %v", res.ItemIDs, err)
	}
}

func TestChoiceSizeLimit(t *testing.T) {
	s, st := newChoiceSvc(t)
	trip := seedLong(st)
	var ids []int64
	for i := 0; i < 7; i++ {
		ids = append(ids, seedPlan(st, trip, fmt.Sprint("P", i), "2027-03-02", "morning", -1, 0))
	}
	if _, err := s.CreateChoice(context.Background(), pOwner, trip, idsReq(0, ids...)); !errors.Is(err, errTooManyOptions) {
		t.Fatalf("7 = %v", err)
	}
	if res, err := s.CreateChoice(context.Background(), pOwner, trip, idsReq(0, ids[:6]...)); err != nil || len(res.ItemIDs) != 6 {
		t.Fatalf("6 = %v, %v", res.ItemIDs, err)
	}
}

func TestChoiceViewerAndOutsiderDenied(t *testing.T) {
	s, st := newChoiceSvc(t)
	trip := seedLong(st)
	a := seedPlan(st, trip, "A", "2027-03-02", "morning", -1, 0)
	b := seedPlan(st, trip, "B", "2027-03-02", "morning", -1, 0)
	if _, err := s.CreateChoice(context.Background(), pViewer, trip, idsReq(0, a, b)); !errors.Is(err, errRoleDenied) {
		t.Fatalf("viewer = %v", err)
	}
	if _, err := s.CreateChoice(context.Background(), pStranger, trip, idsReq(0, a, b)); !errors.Is(err, errTripNotFound) {
		t.Fatalf("stranger = %v", err)
	}
	if len(st.choiceRows()) != 0 {
		t.Fatal("a refused create left a choice")
	}
}

func seedMarkOn(st *fakeStore, trip int64, email string, item, idea int64) {
	m := db.Mark{TripID: trip, Email: email}
	if item > 0 {
		m.ItemID = pgInt8(item)
	}
	if idea > 0 {
		m.IdeaID = pgInt8(idea)
	}
	st.seedMark(m)
}

func marksOnItem(st *fakeStore, item int64) int {
	n := 0
	for _, m := range st.markRows() {
		if m.ItemID.Valid && m.ItemID.Int64 == item {
			n++
		}
	}
	return n
}

func TestUpdateChoiceKeepsAddsAndRemovesOptions(t *testing.T) {
	s, st := newChoiceSvc(t)
	ctx := context.Background()
	trip := seedLong(st)
	a := seedPlan(st, trip, "A", "2027-03-02", "morning", -1, 0)
	b := seedPlan(st, trip, "B", "2027-03-02", "morning", -1, 0)
	c := seedPlan(st, trip, "C", "2027-03-02", "morning", -1, 0)
	d := seedPlan(st, trip, "D", "2027-03-02", "morning", -1, 0)
	choice := st.seedChoice(db.Choice{TripID: trip}, a, b, c)
	seedMarkOn(st, trip, pOwner, a, 0)
	seedMarkOn(st, trip, pEditor, b, 0)
	seedMarkOn(st, trip, pOwner, c, 0)
	idea := seedIdeaBy(st, trip, pOwner, "Idea")
	seedMarkOn(st, trip, pOwner, 0, idea)

	// Keep a and b, drop c, add d.
	res, err := s.UpdateChoice(ctx, pEditor, trip, choice, idsReq(1, d, b, a))
	if err != nil {
		t.Fatal(err)
	}
	if res.Choice.Version != 2 || !slices.Equal(res.ItemIDs, []int64{a, b, d}) {
		t.Fatalf("result v%d %v", res.Choice.Version, res.ItemIDs)
	}
	if marksOnItem(st, a) != 1 || marksOnItem(st, b) != 1 || marksOnItem(st, c) != 0 {
		t.Fatalf("marks a=%d b=%d c=%d, want 1 1 0", marksOnItem(st, a), marksOnItem(st, b), marksOnItem(st, c))
	}
	if len(st.markRows()) != 3 {
		t.Fatalf("idea mark lost: %d marks", len(st.markRows()))
	}
	if got := storedItem(t, st, c); got.Version != 1 {
		t.Fatalf("a removed option's version changed: %d", got.Version)
	}
	// The unchanged set keeps the version.
	res, err = s.UpdateChoice(ctx, pEditor, trip, choice, idsReq(2, a, b, d))
	if err != nil || res.Choice.Version != 2 {
		t.Fatalf("no-op save = v%d, %v", res.Choice.Version, err)
	}
}

func TestUpdateChoiceStaleVersionAnswersCurrent(t *testing.T) {
	s, st := newChoiceSvc(t)
	ctx := context.Background()
	trip := seedLong(st)
	a := seedPlan(st, trip, "A", "2027-03-02", "morning", -1, 0)
	b := seedPlan(st, trip, "B", "2027-03-02", "morning", -1, 0)
	c := seedPlan(st, trip, "C", "2027-03-02", "morning", -1, 0)
	choice := st.seedChoice(db.Choice{TripID: trip, Version: 3}, a, b)
	_, err := s.UpdateChoice(ctx, pOwner, trip, choice, idsReq(1, a, b, c))
	var rc *recordConflictError
	if !errors.As(err, &rc) || rc.currentVersion != 3 {
		t.Fatalf("stale PUT = %v", err)
	}
	cur, ok := rc.current.(choiceOut)
	if !ok || cur.ID != choice || cur.Version != 3 || !slices.Equal(cur.ItemIDs, []int64{a, b}) {
		t.Fatalf("current = %#v", rc.current)
	}
	// The stale version wins over a bad option.
	_, err = s.UpdateChoice(ctx, pOwner, trip, choice, idsReq(1, a, 99001))
	if !errors.As(err, &rc) {
		t.Fatalf("stale + bad option = %v, want version_conflict", err)
	}
	// With the right version the bad option is reported.
	_, err = s.UpdateChoice(ctx, pOwner, trip, choice, idsReq(3, a, 99001))
	wantOptionError(t, err, "option_gone", 99001)
	// Stale DELETE answers current too.
	err = s.DeleteChoice(ctx, pOwner, trip, choice, choiceRequest{Version: rawJSON(`1`)})
	if !errors.As(err, &rc) || len(st.choiceRows()) != 1 {
		t.Fatalf("stale DELETE = %v", err)
	}
}

func TestUpdateChoiceGoneAndShape(t *testing.T) {
	s, st := newChoiceSvc(t)
	ctx := context.Background()
	trip := seedLong(st)
	a := seedPlan(st, trip, "A", "2027-03-02", "morning", -1, 0)
	b := seedPlan(st, trip, "B", "2027-03-02", "morning", -1, 0)
	if _, err := s.UpdateChoice(ctx, pOwner, trip, 9999, idsReq(1, a, b)); !errors.Is(err, errItemGone) {
		t.Fatalf("gone PUT = %v", err)
	}
	if err := s.DeleteChoice(ctx, pOwner, trip, 9999, choiceRequest{Version: rawJSON(`1`)}); !errors.Is(err, errItemGone) {
		t.Fatalf("gone DELETE = %v", err)
	}
	choice := st.seedChoice(db.Choice{TripID: trip}, a, b)
	_, err := s.UpdateChoice(ctx, pOwner, trip, choice, choiceRequest{ItemIDs: rawJSON(`[1,2]`), Version: rawJSON(`"1"`)})
	wantValidation(t, err, "invalid_version")
	_, err = s.UpdateChoice(ctx, pOwner, trip, choice, idsReq(0, a, b))
	wantValidation(t, err, "invalid_version")
	err = s.DeleteChoice(ctx, pOwner, trip, choice, choiceRequest{})
	wantValidation(t, err, "invalid_version")
	// A gone choice answers 410 before the option checks.
	if _, err := s.UpdateChoice(ctx, pOwner, trip, 9999, idsReq(1, 99001, 99002)); !errors.Is(err, errItemGone) {
		t.Fatalf("gone before options = %v", err)
	}
}

func TestUpdateChoiceItemInChoiceAndTogetherness(t *testing.T) {
	s, st := newChoiceSvc(t)
	ctx := context.Background()
	trip := seedLong(st)
	a := seedPlan(st, trip, "A", "2027-03-02", "morning", -1, 0)
	b := seedPlan(st, trip, "B", "2027-03-02", "morning", -1, 0)
	c := seedPlan(st, trip, "C", "2027-03-02", "morning", -1, 0)
	e := seedPlan(st, trip, "E", "2027-03-02", "morning", -1, 0)
	late := seedPlan(st, trip, "Late", "2027-03-02", "evening", -1, 0)
	choice := st.seedChoice(db.Choice{TripID: trip}, a, b)
	st.seedChoice(db.Choice{TripID: trip}, c, e)
	_, err := s.UpdateChoice(ctx, pOwner, trip, choice, idsReq(1, a, b, c))
	wantOptionError(t, err, "item_in_choice", c)
	if _, err := s.UpdateChoice(ctx, pOwner, trip, choice, idsReq(1, a, late)); !errors.Is(err, errOptionsNotTogether) {
		t.Fatalf("not together = %v", err)
	}
}

// A degenerate one-option choice (an older image deleted its sibling) can be repaired through PUT.
func TestUpdateChoiceRepairsADegenerateChoice(t *testing.T) {
	s, st := newChoiceSvc(t)
	trip := seedLong(st)
	a := seedPlan(st, trip, "A", "2027-03-02", "morning", -1, 0)
	b := seedPlan(st, trip, "B", "2027-03-02", "morning", -1, 0)
	choice := st.seedChoice(db.Choice{TripID: trip}, a)
	res, err := s.UpdateChoice(context.Background(), pOwner, trip, choice, idsReq(1, a, b))
	if err != nil || res.Choice.Version != 2 || len(res.ItemIDs) != 2 {
		t.Fatalf("repair = %v, %v", res, err)
	}
}

func TestDeleteChoiceClearsOnlyItsOptionsMarks(t *testing.T) {
	s, st := newChoiceSvc(t)
	ctx := context.Background()
	trip := seedLong(st)
	a := seedPlan(st, trip, "A", "2027-03-02", "morning", -1, 0)
	b := seedPlan(st, trip, "B", "2027-03-02", "morning", -1, 0)
	c := seedPlan(st, trip, "C", "2027-03-03", "morning", -1, 0)
	d := seedPlan(st, trip, "D", "2027-03-03", "morning", -1, 0)
	choice := st.seedChoice(db.Choice{TripID: trip}, a, b)
	st.seedChoice(db.Choice{TripID: trip}, c, d)
	idea := seedIdeaBy(st, trip, pOwner, "Idea")
	seedMarkOn(st, trip, pOwner, a, 0)
	seedMarkOn(st, trip, pEditor, a, 0)
	seedMarkOn(st, trip, pOwner, b, 0)
	seedMarkOn(st, trip, pOwner, c, 0)
	seedMarkOn(st, trip, pOwner, 0, idea)
	itemsBefore := fmt.Sprint(st.itemRows())

	if err := s.DeleteChoice(ctx, pEditor, trip, choice, choiceRequest{Version: rawJSON(`1`)}); err != nil {
		t.Fatal(err)
	}
	if len(st.choiceRows()) != 1 || len(st.optionRows()) != 2 {
		t.Fatalf("choices=%d options=%d, want 1 and 2", len(st.choiceRows()), len(st.optionRows()))
	}
	if marksOnItem(st, a) != 0 || marksOnItem(st, b) != 0 || marksOnItem(st, c) != 1 || len(st.markRows()) != 2 {
		t.Fatalf("marks after ungroup: %v", st.markRows())
	}
	if fmt.Sprint(st.itemRows()) != itemsBefore {
		t.Fatal("ungroup changed an item")
	}
	if err := s.DeleteChoice(ctx, pEditor, trip, choice, choiceRequest{Version: rawJSON(`1`)}); !errors.Is(err, errItemGone) {
		t.Fatalf("second ungroup = %v", err)
	}
}

func TestGroupingNeverChangesItemVersionAndStaleEditStillSaves(t *testing.T) {
	h := newHarness(t)
	s, st := h.srv.Choices, h.store
	ctx := context.Background()
	trip := seedLong(st)
	a := seedPlan(st, trip, "A", "2027-03-02", "morning", -1, 0)
	b := seedPlan(st, trip, "B", "2027-03-02", "morning", -1, 0)
	res, err := s.CreateChoice(ctx, pOwner, trip, idsReq(0, a, b))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.UpdateChoice(ctx, pOwner, trip, res.Choice.ID, idsReq(1, a, b)); err != nil {
		t.Fatal(err)
	}
	if err = s.DeleteChoice(ctx, pOwner, trip, res.Choice.ID, choiceRequest{Version: rawJSON(`1`)}); err != nil {
		t.Fatal(err)
	}
	if storedItem(t, st, a).Version != 1 || storedItem(t, st, b).Version != 1 {
		t.Fatal("an item version moved")
	}
	// A version read before the grouping still saves a title edit.
	_, err = h.srv.Items.UpdateItem(ctx, pOwner, trip, a, itemReq(body(food(), "title", "Renamed", "version", 1)))
	if err != nil {
		t.Fatalf("edit after grouping: %v", err)
	}
}

func TestChoiceRoutesAnswerTheContractShapes(t *testing.T) {
	hn := newHarness(t)
	trip := seedLong(hn.store)
	a := seedPlan(hn.store, trip, "A", "2027-03-02", "morning", -1, 0)
	b := seedPlan(hn.store, trip, "B", "2027-03-02", "morning", -1, 0)
	stayID := hn.store.seedItem(db.Item{TripID: trip, Type: "stay", Title: "Hotel", StartDate: dateOf("2027-03-02"), EndDate: dateOf("2027-03-03"), TimeZone: "UTC", Version: 1})
	path := fmt.Sprintf("/api/trips/%d/choices", trip)

	rec := hn.as(pViewer, req{method: "POST", path: path, body: fmt.Sprintf(`{"item_ids":[%d,%d]}`, a, b)})
	wantCode(t, "viewer create", rec, 403, "role_denied")
	rec = hn.as(pOwner, req{method: "POST", path: path, body: fmt.Sprintf(`{"item_ids":[%d,%d]}`, a, stayID)})
	wantCode(t, "stay", rec, 409, "option_type")
	if got := rec.Body.String(); got != fmt.Sprintf("{\"error\":\"option_type\",\"ids\":[%d]}\n", stayID) {
		t.Errorf("option_type body = %q", got)
	}
	rec = hn.as(pOwner, req{method: "POST", path: path, body: fmt.Sprintf(`{"item_ids":[%d]}`, a)})
	wantCode(t, "one", rec, 400, "too_few_options")
	rec = hn.as(pOwner, req{method: "POST", path: path, body: `{"item_ids":"x"}`})
	wantCode(t, "shape", rec, 400, "invalid_options")
	rec = hn.as(pOwner, req{method: "POST", path: path, body: fmt.Sprintf(`{"item_ids":[%d,%d]}`, b, a)})
	if rec.Code != 201 {
		t.Fatalf("create = %d %q", rec.Code, rec.Body.String())
	}
	var got struct {
		Choice choiceOut `json:"choice"`
	}
	decode(t, rec.Body.String(), &got)
	if got.Choice.Version != 1 || !slices.Equal(got.Choice.ItemIDs, []int64{a, b}) {
		t.Fatalf("choice = %#v", got.Choice)
	}
	rec = hn.as(pOwner, req{method: "POST", path: path, body: fmt.Sprintf(`{"item_ids":[%d,%d]}`, a, b)})
	wantCode(t, "again", rec, 409, "item_in_choice")

	one := fmt.Sprintf("%s/%d", path, got.Choice.ID)
	rec = hn.as(pOwner, req{method: "PUT", path: one, body: fmt.Sprintf(`{"version":9,"item_ids":[%d,%d]}`, a, b)})
	if rec.Code != 409 {
		t.Fatalf("stale PUT = %d", rec.Code)
	}
	var conflict struct {
		Error   string    `json:"error"`
		Current choiceOut `json:"current"`
	}
	decode(t, rec.Body.String(), &conflict)
	if conflict.Error != "version_conflict" || conflict.Current.ID != got.Choice.ID {
		t.Fatalf("conflict = %#v", conflict)
	}
	rec = hn.as(pOwner, req{method: "PUT", path: path + "/007", body: `{}`})
	wantCode(t, "non-canonical id", rec, 410, "item_gone")
	rec = hn.as(pOwner, req{method: "DELETE", path: one, body: `{"version":1}`})
	if rec.Code != 204 {
		t.Fatalf("delete = %d", rec.Code)
	}
	rec = hn.as(pOwner, req{method: "DELETE", path: one, body: `{"version":1}`})
	wantCode(t, "delete again", rec, 410, "item_gone")
}

// Two concurrent creates claiming the same plan: exactly one wins, the other gets item_in_choice.
func TestChoiceCreateRace(t *testing.T) {
	s, st := newChoiceSvc(t)
	ctx := context.Background()
	for i := 0; i < 50; i++ {
		trip := seedLong(st)
		shared := seedPlan(st, trip, "Shared", "2027-03-02", "morning", -1, 0)
		p := seedPlan(st, trip, "P", "2027-03-02", "morning", -1, 0)
		q := seedPlan(st, trip, "Q", "2027-03-02", "morning", -1, 0)
		start := make(chan struct{})
		var wg sync.WaitGroup
		errs := make([]error, 2)
		for j, other := range []int64{p, q} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				_, errs[j] = s.CreateChoice(ctx, []string{pOwner, pEditor}[j], trip, idsReq(0, shared, other))
			}()
		}
		close(start)
		wg.Wait()
		ok, lost := 0, 0
		for _, err := range errs {
			var oe *optionIDsError
			switch {
			case err == nil:
				ok++
			case errors.As(err, &oe) && oe.code == "item_in_choice" && slices.Equal(oe.ids, []int64{shared}):
				lost++
			default:
				t.Fatalf("iter %d: %v", i, err)
			}
		}
		if ok != 1 || lost != 1 {
			t.Fatalf("iter %d: ok=%d lost=%d", i, ok, lost)
		}
		n := 0
		for _, o := range st.optionRows() {
			if o.ItemID == shared {
				n++
			}
		}
		if n != 1 {
			t.Fatalf("iter %d: shared plan has %d option rows", i, n)
		}
	}
}
