package app

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

func markReq(kind string, id int64, in bool) markRequest {
	return markRequest{Kind: rawJSON(mustJSON(kind)), ID: rawJSON(fmt.Sprint(id)), In: rawJSON(fmt.Sprint(in))}
}

// choiceWorld seeds a trip with a two-option choice and an idea.
func choiceWorld(st *fakeStore) (trip, a, b, idea, choice int64) {
	trip = seedLong(st)
	a = seedPlan(st, trip, "A", "2027-03-02", "morning", -1, 0)
	b = seedPlan(st, trip, "B", "2027-03-02", "morning", -1, 0)
	choice = st.seedChoice(db.Choice{TripID: trip}, a, b)
	idea = seedIdeaBy(st, trip, pOwner, "Tapas")
	return
}

func TestMarkTwiceKeepsOneAndUnmarkWhenNotMarkedIs200(t *testing.T) {
	s, st := newChoiceSvc(t)
	trip, a, _, _, _ := choiceWorld(st)
	ctx := context.Background()
	for i := 0; i < 2; i++ {
		res, err := s.SetMark(ctx, pEditor, trip, markReq("option", a, true))
		if err != nil || len(res.Marks) != 1 || !res.Marks[0].Mine {
			t.Fatalf("mark %d = %#v, %v", i, res, err)
		}
	}
	if marksOnItem(st, a) != 1 {
		t.Fatalf("marks = %d, want 1", marksOnItem(st, a))
	}
	res, err := s.SetMark(ctx, pEditor, trip, markReq("option", a, false))
	if err != nil || len(res.Marks) != 0 || marksOnItem(st, a) != 0 {
		t.Fatalf("unmark = %#v, %v", res, err)
	}
	if res, err = s.SetMark(ctx, pEditor, trip, markReq("option", a, false)); err != nil || len(res.Marks) != 0 {
		t.Fatalf("unmark again = %#v, %v", res, err)
	}
}

func TestMarkOnAPlanOutsideAChoiceIsNotMarkable(t *testing.T) {
	s, st := newChoiceSvc(t)
	trip, _, _, _, _ := choiceWorld(st)
	loose := seedPlan(st, trip, "Loose", "2027-03-04", "morning", -1, 0)
	_, err := s.SetMark(context.Background(), pOwner, trip, markReq("option", loose, true))
	if !errors.Is(err, errNotMarkable) {
		t.Fatalf("err = %v, want errNotMarkable", err)
	}
	if len(st.markRows()) != 0 {
		t.Fatal("a refused mark left a row")
	}
}

func TestTakeBackAfterThePlanLeftItsChoiceIsASuccessfulNoOp(t *testing.T) {
	s, st := newChoiceSvc(t)
	trip, _, _, _, _ := choiceWorld(st)
	loose := seedPlan(st, trip, "Loose", "2027-03-04", "morning", -1, 0)
	res, err := s.SetMark(context.Background(), pOwner, trip, markReq("option", loose, false))
	if err != nil || len(res.Marks) != 0 || res.In {
		t.Fatalf("take-back on a plan in no choice = %#v, %v", res, err)
	}
}

func TestMarkOnGoneTargetsIs410(t *testing.T) {
	s, st := newChoiceSvc(t)
	trip, _, _, _, _ := choiceWorld(st)
	ctx := context.Background()
	if _, err := s.SetMark(ctx, pOwner, trip, markReq("idea", 9999, true)); !errors.Is(err, errItemGone) {
		t.Fatalf("gone idea = %v", err)
	}
	if _, err := s.SetMark(ctx, pOwner, trip, markReq("option", 9999, true)); !errors.Is(err, errItemGone) {
		t.Fatalf("gone item = %v", err)
	}
}

func TestMarkBadShapesAre400AndChangeNothing(t *testing.T) {
	s, st := newChoiceSvc(t)
	trip, a, _, _, _ := choiceWorld(st)
	seedMarkOn(st, trip, pOwner, a, 0)
	ctx := context.Background()
	id := rawJSON(fmt.Sprint(a))
	cases := map[string]markRequest{
		"bad kind":     {Kind: rawJSON(`"plan"`), ID: id, In: rawJSON(`false`)},
		"missing kind": {ID: id, In: rawJSON(`false`)},
		"numeric kind": {Kind: rawJSON(`1`), ID: id, In: rawJSON(`false`)},
		"missing id":   {Kind: rawJSON(`"option"`), In: rawJSON(`false`)},
		"zero id":      {Kind: rawJSON(`"option"`), ID: rawJSON(`0`), In: rawJSON(`false`)},
		"string id":    {Kind: rawJSON(`"option"`), ID: rawJSON(`"1"`), In: rawJSON(`false`)},
		"float id":     {Kind: rawJSON(`"option"`), ID: rawJSON(`1.5`), In: rawJSON(`false`)},
		"missing in":   {Kind: rawJSON(`"option"`), ID: id},
		"null in":      {Kind: rawJSON(`"option"`), ID: id, In: rawJSON(`null`)},
		"non-bool in":  {Kind: rawJSON(`"option"`), ID: id, In: rawJSON(`"false"`)},
		"numeric in":   {Kind: rawJSON(`"option"`), ID: id, In: rawJSON(`0`)},
	}
	for name, req := range cases {
		_, err := s.SetMark(ctx, pOwner, trip, req)
		wantValidation(t, err, "invalid_mark")
		if len(st.markRows()) != 1 {
			t.Fatalf("%s changed the marks: %d rows", name, len(st.markRows()))
		}
	}
}

func TestMarkAnswerOmitsNonMembersAndDeletedTargetsAre410(t *testing.T) {
	h := newHarness(t)
	st := h.store
	trip, a, b, idea, _ := choiceWorld(st)
	ctx := context.Background()
	seedMarkOn(st, trip, "ghost@x.y", a, 0)
	res, err := h.srv.Choices.SetMark(ctx, pOwner, trip, markReq("option", a, true))
	if err != nil || len(res.Marks) != 1 || !res.Marks[0].Mine {
		t.Fatalf("answer = %#v, %v", res, err)
	}
	if err := h.srv.Items.DeleteItem(ctx, pOwner, trip, b, itemReq(`{"version":1}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := h.srv.Choices.SetMark(ctx, pOwner, trip, markReq("option", b, true)); !errors.Is(err, errItemGone) {
		t.Fatalf("deleted item = %v", err)
	}
	if err := h.srv.Ideas.DeleteIdea(ctx, pOwner, trip, idea, ideaReq(`{"version":1}`)); err != nil {
		t.Fatalf("delete idea: %v", err)
	}
	if _, err := h.srv.Choices.SetMark(ctx, pOwner, trip, markReq("idea", idea, true)); !errors.Is(err, errItemGone) {
		t.Fatalf("deleted idea = %v", err)
	}
}

func TestViewerCanMarkButStrangerCannot(t *testing.T) {
	s, st := newChoiceSvc(t)
	trip, a, _, idea, _ := choiceWorld(st)
	ctx := context.Background()
	if _, err := s.SetMark(ctx, pViewer, trip, markReq("option", a, true)); err != nil {
		t.Fatalf("viewer option = %v", err)
	}
	if _, err := s.SetMark(ctx, pViewer, trip, markReq("idea", idea, true)); err != nil {
		t.Fatalf("viewer idea = %v", err)
	}
	if _, err := s.SetMark(ctx, pStranger, trip, markReq("option", a, true)); !errors.Is(err, errTripNotFound) {
		t.Fatalf("stranger = %v", err)
	}
}

func TestTwoPeopleMarkingTheSameOptionBothShow(t *testing.T) {
	s, st := newChoiceSvc(t)
	trip, a, _, _, _ := choiceWorld(st)
	seedDisplayName(st, pEditor, "Ed")
	ctx := context.Background()
	if _, err := s.SetMark(ctx, pOwner, trip, markReq("option", a, true)); err != nil {
		t.Fatal(err)
	}
	res, err := s.SetMark(ctx, pEditor, trip, markReq("option", a, true))
	if err != nil || len(res.Marks) != 2 {
		t.Fatalf("res = %#v, %v", res, err)
	}
	if res.Marks[0].Name != "owner" || res.Marks[0].Mine || res.Marks[1].Name != "Ed" || !res.Marks[1].Mine {
		t.Fatalf("marks = %#v", res.Marks)
	}
}

func TestViewListsChoicesAndMarksInOrderWithMineAndNames(t *testing.T) {
	h := newHarness(t)
	st := h.store
	trip, a, b, idea, choice := choiceWorld(st)
	seedDisplayName(st, pEditor, "Ed")
	ctx := context.Background()
	for _, step := range []struct {
		actor, kind string
		id          int64
	}{{pOwner, "option", b}, {pEditor, "option", b}, {pEditor, "idea", idea}} {
		if _, err := h.srv.Choices.SetMark(ctx, step.actor, trip, markReq(step.kind, step.id, true)); err != nil {
			t.Fatal(err)
		}
	}
	v, err := h.srv.Items.View(ctx, pEditor, trip)
	if err != nil {
		t.Fatal(err)
	}
	if len(v.Choices) != 1 || v.Choices[0].ID != choice || !slices.Equal(v.Choices[0].ItemIDs, []int64{a, b}) {
		t.Fatalf("choices = %#v", v.Choices)
	}
	want := []viewMarkOut{{"option", b, "owner", false}, {"option", b, "Ed", true}, {"idea", idea, "Ed", true}}
	if !slices.Equal(v.Marks, want) {
		t.Fatalf("marks = %#v, want %#v", v.Marks, want)
	}
	owner, err := h.srv.Items.View(ctx, pOwner, trip)
	if err != nil || !owner.Marks[0].Mine || owner.Marks[1].Mine {
		t.Fatalf("owner marks = %#v, %v", owner.Marks, err)
	}
}

func TestViewNeverNullAndKeepsADegenerateChoice(t *testing.T) {
	h := newHarness(t)
	st := h.store
	trip := seedLong(st)
	ctx := context.Background()
	v, err := h.srv.Items.View(ctx, pOwner, trip)
	if err != nil || v.Choices == nil || v.Marks == nil {
		t.Fatalf("empty view = %#v, %v", v, err)
	}
	a := seedPlan(st, trip, "A", "2027-03-02", "morning", -1, 0)
	b := seedPlan(st, trip, "B", "2027-03-09", "evening", -1, 0) // moved apart behind the service's back
	st.seedChoice(db.Choice{TripID: trip}, a, b)
	if v, err = h.srv.Items.View(ctx, pOwner, trip); err != nil || len(v.Choices) != 1 || len(v.Choices[0].ItemIDs) != 2 {
		t.Fatalf("degenerate view = %#v, %v", v.Choices, err)
	}
}

func TestViewDropsMarksOfPlansThatLeftAndOfNonMembers(t *testing.T) {
	h := newHarness(t)
	st := h.store
	trip, a, b, idea, choice := choiceWorld(st)
	c := seedPlan(st, trip, "C", "2027-03-02", "morning", -1, 0)
	ctx := context.Background()
	for _, id := range []int64{a, b, c} {
		seedMarkOn(st, trip, pOwner, id, 0)
	}
	seedMarkOn(st, trip, "ghost@x.y", 0, idea) // not a member of the trip
	seedMarkOn(st, trip, "ghost@x.y", a, 0)

	// c is in no choice: its mark never shows.
	v, err := h.srv.Items.View(ctx, pOwner, trip)
	if err != nil || len(v.Marks) != 2 {
		t.Fatalf("marks = %#v, %v", v.Marks, err)
	}
	// PUT removes b from the choice: b's mark goes.
	if _, err := h.srv.Choices.UpdateChoice(ctx, pOwner, trip, choice, idsReq(1, a, c)); err != nil {
		t.Fatal(err)
	}
	if v, err = h.srv.Items.View(ctx, pOwner, trip); err != nil || len(v.Marks) != 2 || v.Marks[0].ID == b || v.Marks[1].ID == b {
		t.Fatalf("after PUT marks = %#v, %v", v.Marks, err)
	}
	// DELETE ungroups: no option marks remain.
	if err := h.srv.Choices.DeleteChoice(ctx, pOwner, trip, choice, idsReq(2)); err != nil {
		t.Fatal(err)
	}
	if v, err = h.srv.Items.View(ctx, pOwner, trip); err != nil || len(v.Marks) != 0 {
		t.Fatalf("after DELETE marks = %#v, %v", v.Marks, err)
	}
}

func TestViewDropsMarksAfterADissolvingDelete(t *testing.T) {
	h := newHarness(t)
	st := h.store
	trip, a, b, _, _ := choiceWorld(st)
	ctx := context.Background()
	seedMarkOn(st, trip, pOwner, a, 0)
	seedMarkOn(st, trip, pOwner, b, 0)
	if err := h.srv.Items.DeleteItem(ctx, pOwner, trip, a, itemReq(`{"version":1}`)); err != nil {
		t.Fatal(err)
	}
	v, err := h.srv.Items.View(ctx, pOwner, trip)
	if err != nil || len(v.Marks) != 0 || len(v.Choices) != 0 {
		t.Fatalf("after dissolve = %#v %#v, %v", v.Marks, v.Choices, err)
	}
}

func TestMarksRouteAnswersTheContractShape(t *testing.T) {
	hn := newHarness(t)
	trip, a, _, _, _ := choiceWorld(hn.store)
	path := fmt.Sprintf("/api/trips/%d/marks", trip)
	rec := hn.as(pViewer, req{method: "PUT", path: path, body: fmt.Sprintf(`{"kind":"option","id":%d,"in":true}`, a)})
	if rec.Code != 200 {
		t.Fatalf("mark = %d %q", rec.Code, rec.Body.String())
	}
	want := fmt.Sprintf("{\"id\":%d,\"kind\":\"option\",\"marks\":[{\"name\":\"viewer\",\"mine\":true}]}\n", a)
	if rec.Body.String() != want {
		t.Fatalf("body = %q, want %q", rec.Body.String(), want)
	}
	rec = hn.as(pViewer, req{method: "PUT", path: path, body: `{"kind":"option","id":1,"in":"yes"}`})
	wantCode(t, "bad in", rec, 400, "invalid_mark")
	loose := seedPlan(hn.store, trip, "Loose", "2027-03-04", "morning", -1, 0)
	rec = hn.as(pOwner, req{method: "PUT", path: path, body: fmt.Sprintf(`{"kind":"option","id":%d,"in":true}`, loose)})
	wantCode(t, "not markable", rec, 409, "not_markable")
	rec = hn.as(pOwner, req{method: "PUT", path: path, body: `{"kind":"idea","id":9999,"in":true}`})
	wantCode(t, "idea gone", rec, 410, "item_gone")
}
