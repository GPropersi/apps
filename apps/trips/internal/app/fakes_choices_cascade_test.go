package app

import (
	"context"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

func i8(v int64) pgtype.Int8 { return pgtype.Int8{Int64: v, Valid: true} }

// seedChoiceWorld plants one trip with two plans in a choice, an idea, a member each for alice and bob, and marks on both
// kinds of target (carol is not a member, so her mark must stay out of every listing).
func seedChoiceWorld(st *fakeStore) (trip, a, b, idea, choice int64) {
	trip = st.seedTrip(db.Trip{Name: "T", Version: 1})
	st.seedTripMember(trip, "alice@example.test", "owner")
	st.seedTripMember(trip, "bob@example.test", "viewer")
	a = st.seedItem(db.Item{TripID: trip, Type: "activity", Title: "A"})
	b = st.seedItem(db.Item{TripID: trip, Type: "activity", Title: "B"})
	idea = st.seedIdea(db.Idea{TripID: trip, Type: "explore", Title: "I"})
	choice = st.seedChoice(db.Choice{TripID: trip}, a, b)
	st.seedMark(db.Mark{TripID: trip, Email: "alice@example.test", ItemID: i8(a)})
	st.seedMark(db.Mark{TripID: trip, Email: "bob@example.test", ItemID: i8(a)})
	st.seedMark(db.Mark{TripID: trip, Email: "alice@example.test", IdeaID: i8(idea)})
	st.seedMark(db.Mark{TripID: trip, Email: "carol@example.test", IdeaID: i8(idea)})
	return trip, a, b, idea, choice
}

func TestFakeMarkListingsOnlyCountCurrentMembers(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	trip, a, _, idea, _ := seedChoiceWorld(st)
	st.mu.Lock()
	st.personSettings["alice@example.test"] = db.PersonSetting{Email: "alice@example.test", DisplayName: "Ana"}
	st.mu.Unlock()

	all, err := st.ListMarks(ctx, trip)
	if err != nil || len(all) != 3 {
		t.Fatalf("ListMarks = %v, %v, want 3 member marks", all, err)
	}
	if all[0].Name != "Ana" || all[1].Name != "" {
		t.Errorf("names = %q, %q, want the display name then empty", all[0].Name, all[1].Name)
	}
	target, err := st.ListTargetMarks(ctx, db.ListTargetMarksParams{TripID: trip, ItemID: i8(a)})
	if err != nil || len(target) != 2 {
		t.Errorf("ListTargetMarks(item) = %v, %v, want 2", target, err)
	}
	if n, err := st.CountIdeaMarks(ctx, db.CountIdeaMarksParams{TripID: trip, IdeaID: i8(idea)}); err != nil || n != 1 {
		t.Errorf("CountIdeaMarks = %d, %v, want 1 (carol is not a member)", n, err)
	}
	if n, _ := st.CountIdeaMarks(ctx, db.CountIdeaMarksParams{TripID: trip + 1, IdeaID: i8(idea)}); n != 0 {
		t.Errorf("CountIdeaMarks of another trip = %d, want 0", n)
	}
}

func TestFakeInsertMarkIsIdempotent(t *testing.T) {
	ctx := context.Background()
	st := newFakeStore()
	trip, _, b, _, _ := seedChoiceWorld(st)
	arg := db.InsertMarkParams{TripID: trip, Email: "bob@example.test", ItemID: i8(b)}
	if n, err := st.InsertMark(ctx, arg); err != nil || n != 1 {
		t.Fatalf("first InsertMark = %d, %v", n, err)
	}
	if n, err := st.InsertMark(ctx, arg); err != nil || n != 0 {
		t.Fatalf("second InsertMark = %d, %v, want 0 rows", n, err)
	}
	if rows, _ := st.ListTargetMarks(ctx, db.ListTargetMarksParams{TripID: trip, ItemID: i8(b)}); len(rows) != 1 {
		t.Errorf("marks on the plan = %d, want 1", len(rows))
	}
}

func TestFakeOptionPrimaryKeyKeepsAPlanInOneChoice(t *testing.T) {
	st := newFakeStore()
	trip, a, _, _, _ := seedChoiceWorld(st)
	other, _ := st.InsertChoice(context.Background(), trip)
	err := st.InsertChoiceOption(context.Background(), db.InsertChoiceOptionParams{ItemID: a, ChoiceID: other.ID, TripID: trip})
	if err != errChoiceOptionExists {
		t.Errorf("second option for the same plan = %v, want the primary-key violation", err)
	}
}

func TestFakeCascades(t *testing.T) {
	ctx := context.Background()
	t.Run("deleting a plan removes its option row and marks", func(t *testing.T) {
		st := newFakeStore()
		trip, a, _, _, _ := seedChoiceWorld(st)
		if n, err := st.DeleteItem(ctx, db.DeleteItemParams{ID: a, TripID: trip}); err != nil || n != 1 {
			t.Fatalf("DeleteItem = %d, %v", n, err)
		}
		if len(st.optionRows()) != 1 || len(st.markRows()) != 2 || len(st.choiceRows()) != 1 {
			t.Errorf("after: options %v marks %v choices %v", st.optionRows(), st.markRows(), st.choiceRows())
		}
	})
	t.Run("deleting an idea removes its marks", func(t *testing.T) {
		st := newFakeStore()
		trip, _, _, idea, _ := seedChoiceWorld(st)
		if n, err := st.DeleteIdea(ctx, db.DeleteIdeaParams{ID: idea, TripID: trip}); err != nil || n != 1 {
			t.Fatalf("DeleteIdea = %d, %v", n, err)
		}
		if len(st.markRows()) != 2 {
			t.Errorf("marks after = %v, want the two plan marks", st.markRows())
		}
	})
	t.Run("deleting a choice removes its options and keeps the plans and marks", func(t *testing.T) {
		st := newFakeStore()
		trip, _, _, _, choice := seedChoiceWorld(st)
		if n, err := st.DeleteChoice(ctx, db.DeleteChoiceParams{ID: choice, TripID: trip}); err != nil || n != 1 {
			t.Fatalf("DeleteChoice = %d, %v", n, err)
		}
		if len(st.optionRows()) != 0 || len(st.itemRows()) != 2 || len(st.markRows()) != 4 {
			t.Errorf("after: options %v items %d marks %d", st.optionRows(), len(st.itemRows()), len(st.markRows()))
		}
	})
	t.Run("deleting a trip removes choices, options and both kinds of marks", func(t *testing.T) {
		st := newFakeStore()
		trip, _, _, _, _ := seedChoiceWorld(st)
		if n, err := st.DeleteTrip(ctx, trip); err != nil || n != 1 {
			t.Fatalf("DeleteTrip = %d, %v", n, err)
		}
		if len(st.choiceRows())+len(st.optionRows())+len(st.markRows()) != 0 {
			t.Errorf("trip delete left choices %v options %v marks %v", st.choiceRows(), st.optionRows(), st.markRows())
		}
	})
}

// A transaction that fails after a cascading delete gets every cascaded row back.
func TestFakeCascadeUndo(t *testing.T) {
	ctx := context.Background()
	for name, del := range map[string]func(q db.Querier, trip, a, idea, choice int64) error{
		"DeleteItem": func(q db.Querier, trip, a, _, _ int64) error {
			_, err := q.DeleteItem(ctx, db.DeleteItemParams{ID: a, TripID: trip})
			return err
		},
		"DeleteIdea": func(q db.Querier, trip, _, idea, _ int64) error {
			_, err := q.DeleteIdea(ctx, db.DeleteIdeaParams{ID: idea, TripID: trip})
			return err
		},
		"DeleteChoice": func(q db.Querier, trip, _, _, choice int64) error {
			_, err := q.DeleteChoice(ctx, db.DeleteChoiceParams{ID: choice, TripID: trip})
			return err
		},
		"DeleteTrip": func(q db.Querier, trip, _, _, _ int64) error {
			_, err := q.DeleteTrip(ctx, trip)
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			st := newFakeStore()
			trip, a, _, idea, choice := seedChoiceWorld(st)
			before := snapshot(st)
			err := st.InTx(ctx, func(q db.Querier) error {
				if err := del(q, trip, a, idea, choice); err != nil {
					return err
				}
				return context.Canceled
			})
			if err != context.Canceled {
				t.Fatalf("InTx = %v, want the forced error", err)
			}
			if after := snapshot(st); after != before {
				t.Errorf("rollback left changes:\nbefore %s\nafter  %s", before, after)
			}
		})
	}
}
