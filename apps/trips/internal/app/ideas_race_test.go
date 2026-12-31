package app

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
)

func ideaReq(b string) ideaRequest {
	var r ideaRequest
	if err := json.Unmarshal([]byte(b), &r); err != nil {
		panic(err)
	}
	return r
}

// runPair runs a and b at the same instant and waits for both.
func runPair(a, b func()) {
	start := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); <-start; a() }()
	go func() { defer wg.Done(); <-start; b() }()
	close(start)
	wg.Wait()
}

// TestItemDeleteRacingAnIdeaCreate: the trip-row lock serialises the two. Either the idea is created first and the delete
// moves it onto the item's start day, or the delete wins and the create is refused anchor_gone. Never an orphan.
func TestItemDeleteRacingAnIdeaCreate(t *testing.T) {
	hn := newHarness(t)
	ctx := context.Background()
	landed, refused := 0, 0
	for i := 0; i < 50; i++ {
		id := seedLong(hn.store)
		iid := seedFood(hn.store, id, "Dinner", "2027-03-02", 1)
		var delErr, createErr error
		runPair(
			func() { delErr = hn.srv.Items.DeleteItem(ctx, pOwner, id, iid, itemReq(`{"version":1}`)) },
			func() {
				_, createErr = hn.srv.Ideas.CreateIdea(ctx, pViewer, id, ideaReq(body(ideaBase(), "item_id", iid)))
			},
		)
		if delErr != nil {
			t.Fatalf("iter %d: delete: %v", i, delErr)
		}
		ideas := 0
		for _, idea := range hn.store.ideaRows() {
			if idea.TripID != id {
				continue
			}
			ideas++
			if idea.ItemID.Valid {
				t.Fatalf("iter %d: idea %d still points at deleted item %d", i, idea.ID, idea.ItemID.Int64)
			}
			if !idea.Day.Valid || idea.Day.Time.Format("2006-01-02") != "2027-03-02" {
				t.Fatalf("iter %d: idea moved to %+v, want the item's start day", i, idea.Day)
			}
		}
		switch {
		case createErr == nil && ideas == 1:
			landed++
		case errors.Is(createErr, errAnchorGone) && ideas == 0:
			refused++
		default:
			t.Fatalf("iter %d: create err %v with %d ideas", i, createErr, ideas)
		}
	}
	t.Logf("landed on the day %d, refused %d", landed, refused)
}

// TestTripDateChangeRacingADayIdeaCreate: exactly one wins, and no idea ever sits on a day outside the stored dates.
func TestTripDateChangeRacingADayIdeaCreate(t *testing.T) {
	hn := newHarness(t)
	ctx := context.Background()
	for i := 0; i < 50; i++ {
		id := seedLong(hn.store)
		var ideaErr, tripErr error
		runPair(
			func() {
				_, ideaErr = hn.srv.Ideas.CreateIdea(ctx, pViewer, id, ideaReq(body(ideaBase(), "day", "2027-03-08")))
			},
			func() {
				_, tripErr = hn.srv.Trips.Update(ctx, pOwner, id, strandReq("Long", "2027-03-01", "2027-03-05", "Europe/Lisbon", "1"))
			},
		)
		if ideaErr != nil {
			if code := validationCode(t, ideaErr); code != "outside_trip_dates" {
				t.Fatalf("iter %d: idea err %s", i, code)
			}
		}
		if tripErr != nil {
			var ru *recordsInUseError
			if !errors.As(tripErr, &ru) || len(ru.ideas) != 1 {
				t.Fatalf("iter %d: trip err %v", i, tripErr)
			}
		}
		if (ideaErr != nil) == (tripErr != nil) {
			t.Fatalf("iter %d: idea err %v, trip err %v, want exactly one refused", i, ideaErr, tripErr)
		}
		for _, trip := range hn.store.tripRows() {
			if trip.ID != id {
				continue
			}
			for _, idea := range hn.store.ideaRows() {
				if idea.TripID == id && idea.Day.Valid && (idea.Day.Time.Before(trip.StartDate.Time) || idea.Day.Time.After(trip.EndDate.Time)) {
					t.Fatalf("iter %d: idea on %v outside %v..%v", i, idea.Day.Time, trip.StartDate.Time, trip.EndDate.Time)
				}
			}
		}
	}
}

// TestTypeDeleteRacingAnIdeaCreate: exactly one wins and no idea ever points at a missing custom type.
func TestTypeDeleteRacingAnIdeaCreate(t *testing.T) {
	hn := newHarness(t)
	ctx := context.Background()
	for i := 0; i < 50; i++ {
		id := seedLong(hn.store)
		tid := seedType(hn.store, id, "Spa", 1)
		var delErr, createErr error
		runPair(
			func() { delErr = hn.srv.Items.DeleteType(ctx, pOwner, id, tid, typeRequest{Version: rawJSON(`1`)}) },
			func() {
				_, createErr = hn.srv.Ideas.CreateIdea(ctx, pEditor, id, ideaReq(body(ideaBase(), "type", "custom", "custom_type_id", tid)))
			},
		)
		var ru *recordsInUseError
		var ve *validationError
		switch {
		case delErr == nil && errors.As(createErr, &ve) && ve.code == "invalid_type":
		case createErr == nil && errors.As(delErr, &ru) && ru.code == "type_in_use" && len(ru.ideas) == 1:
		default:
			t.Fatalf("iter %d: delete err %v, create err %v, want exactly one refused", i, delErr, createErr)
		}
		types := map[int64]bool{}
		for _, ct := range hn.store.customTypeRows() {
			types[ct.ID] = true
		}
		for _, idea := range hn.store.ideaRows() {
			if idea.TripID == id && idea.CustomTypeID.Valid && !types[idea.CustomTypeID.Int64] {
				t.Fatalf("iter %d: idea %d points at missing type %d", i, idea.ID, idea.CustomTypeID.Int64)
			}
		}
	}
}

// TestIdeaCreateRacingTheCap: two creates at 499 ideas leave exactly 500.
func TestIdeaCreateRacingTheCap(t *testing.T) {
	hn := newHarness(t)
	ctx := context.Background()
	id := seedLong(hn.store)
	for i := 0; i < maxIdeasPerTrip-1; i++ {
		seedIdeaBy(hn.store, id, pViewer, "x")
	}
	var e1, e2 error
	runPair(
		func() { _, e1 = hn.srv.Ideas.CreateIdea(ctx, pViewer, id, ideaReq(body(ideaBase()))) },
		func() { _, e2 = hn.srv.Ideas.CreateIdea(ctx, pEditor, id, ideaReq(body(ideaBase()))) },
	)
	if (e1 == nil) == (e2 == nil) {
		t.Fatalf("errs %v and %v, want exactly one refused", e1, e2)
	}
	if !errors.Is(e1, errTooManyIdeas) && !errors.Is(e2, errTooManyIdeas) {
		t.Fatalf("refusal %v / %v, want too many ideas", e1, e2)
	}
	if n := len(hn.store.ideaRows()); n != maxIdeasPerTrip {
		t.Fatalf("%d ideas, want %d", n, maxIdeasPerTrip)
	}
}

// TestIdeaServiceFailureLeavesNothingBehind: a store failure surfaces as an error from the service and changes no row.
// (The fake fails the first idea query, so this proves error propagation, not mid-transaction rollback, which the fake's
// undo log and test_image.sh against real Postgres cover for items.)
func TestIdeaServiceFailureLeavesNothingBehind(t *testing.T) {
	hn := newHarness(t)
	ctx := context.Background()
	id := seedLong(hn.store)
	idea := seedIdeaBy(hn.store, id, pViewer, "Mine")
	before := snapshot(hn.store)
	hn.store.failIdeaStore = errBoom
	if _, err := hn.srv.Ideas.CreateIdea(ctx, pViewer, id, ideaReq(body(ideaBase()))); err == nil {
		t.Error("create succeeded")
	}
	if _, err := hn.srv.Ideas.UpdateIdea(ctx, pViewer, id, idea, ideaReq(body(ideaBase(), "version", 1))); err == nil {
		t.Error("update succeeded")
	}
	if err := hn.srv.Ideas.DeleteIdea(ctx, pViewer, id, idea, ideaReq(`{"version":1}`)); err == nil {
		t.Error("delete succeeded")
	}
	hn.store.failIdeaStore = nil
	if snapshot(hn.store) != before {
		t.Error("a failed write left changes behind")
	}
}
