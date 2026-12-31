package app

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// seeded names the rows TestFakeTxUndoRestoresEveryTypeAndItemWrite plants before each case.
type seeded struct {
	typeID, itemID, anchorID, ideaID, itemIdeaID int64
}

// TestFakeTxUndoRestoresEveryTypeAndItemWrite runs each type/item/idea write inside InTx, fails the transaction, and
// checks the fake's undo closure put the store back exactly as it was.
func TestFakeTxUndoRestoresEveryTypeAndItemWrite(t *testing.T) {
	errBoom := errors.New("boom")
	const trip = int64(1)
	ctx := context.Background()
	cases := map[string]func(q db.Querier, s seeded) error{
		"InsertCustomType": func(q db.Querier, _ seeded) error {
			_, err := q.InsertCustomType(ctx, db.InsertCustomTypeParams{TripID: trip, Name: "New", Icon: "x", Tint: 1})
			return err
		},
		"UpdateCustomTypeVersioned": func(q db.Querier, s seeded) error {
			_, err := q.UpdateCustomTypeVersioned(ctx, db.UpdateCustomTypeVersionedParams{
				ID: s.typeID, TripID: trip, ExpectedVersion: 1, Name: "Renamed", Icon: "y", Tint: 2})
			return err
		},
		"DeleteCustomType": func(q db.Querier, s seeded) error {
			_, err := q.DeleteCustomType(ctx, db.DeleteCustomTypeParams{ID: s.typeID, TripID: trip})
			return err
		},
		"InsertItem": func(q db.Querier, _ seeded) error {
			_, err := q.InsertItem(ctx, db.InsertItemParams{TripID: trip, Type: "activity", Title: "New item"})
			return err
		},
		"UpdateItemVersioned": func(q db.Querier, s seeded) error {
			_, err := q.UpdateItemVersioned(ctx, db.UpdateItemVersionedParams{
				ID: s.itemID, TripID: trip, ExpectedVersion: 1, Type: "activity", Title: "Renamed item"})
			return err
		},
		"DeleteItem (takes its conversion record with it)": func(q db.Querier, s seeded) error {
			n, err := q.DeleteItem(ctx, db.DeleteItemParams{ID: s.itemID, TripID: trip})
			if err == nil && n != 1 {
				return errors.New("DeleteItem deleted no row")
			}
			return err
		},
		"InsertIdea": func(q db.Querier, _ seeded) error {
			_, err := q.InsertIdea(ctx, db.InsertIdeaParams{TripID: trip, Type: "explore", Title: "New idea"})
			return err
		},
		"InsertIdeaWithID": func(q db.Querier, _ seeded) error {
			_, err := q.InsertIdeaWithID(ctx, db.InsertIdeaWithIDParams{ID: 99, TripID: trip, Type: "explore", Title: "Restored", Version: 3})
			return err
		},
		"UpdateIdeaVersioned": func(q db.Querier, s seeded) error {
			n, err := q.UpdateIdeaVersioned(ctx, db.UpdateIdeaVersionedParams{
				ID: s.ideaID, TripID: trip, ExpectedVersion: 1, Type: "food", Title: "Renamed idea"})
			if err == nil && n != 1 {
				return errors.New("UpdateIdeaVersioned changed no row")
			}
			return err
		},
		"DeleteIdea": func(q db.Querier, s seeded) error {
			_, err := q.DeleteIdea(ctx, db.DeleteIdeaParams{ID: s.ideaID, TripID: trip})
			return err
		},
		"ReattachItemIdeas": func(q db.Querier, s seeded) error {
			rows, err := q.ReattachItemIdeas(ctx, db.ReattachItemIdeasParams{TripID: trip, ItemID: pgtype.Int8{Int64: s.anchorID, Valid: true},
				StartDate: pgtype.Date{Time: time.Date(2027, 5, 2, 0, 0, 0, 0, time.UTC), Valid: true}})
			if err == nil && len(rows) != 1 {
				return errors.New("ReattachItemIdeas moved no idea")
			}
			return err
		},
		"ClearIdeaAuthor": func(q db.Querier, _ seeded) error {
			n, err := q.ClearIdeaAuthor(ctx, db.ClearIdeaAuthorParams{TripID: trip, Email: "Author@Example.Test"})
			if err == nil && n != 3 {
				return errors.New("ClearIdeaAuthor cleared the wrong number of rows")
			}
			return err
		},
		"InsertIdeaConversion": func(q db.Querier, s seeded) error {
			return q.InsertIdeaConversion(ctx, db.InsertIdeaConversionParams{ItemID: s.anchorID, TripID: trip, ItemVersion: 1,
				IdeaID: 7, IdeaVersion: 1, Type: "explore", Title: "Converted"})
		},
	}
	for name, write := range cases {
		t.Run(name, func(t *testing.T) {
			st := newFakeStore()
			s := seeded{}
			s.typeID = st.seedCustomType(db.CustomType{TripID: trip, Name: "Seed", Icon: "s", Tint: 0})
			s.itemID = st.seedItem(db.Item{TripID: trip, Type: "activity", Title: "Seed item"})
			s.anchorID = st.seedItem(db.Item{TripID: trip, Type: "activity", Title: "Anchor item"})
			author := pgtype.Text{String: "author@example.test", Valid: true}
			s.ideaID = st.seedIdea(db.Idea{TripID: trip, Type: "explore", Title: "Seed idea", AuthorEmail: author})
			s.itemIdeaID = st.seedIdea(db.Idea{TripID: trip, Type: "explore", Title: "Item idea", AuthorEmail: author,
				ItemID: pgtype.Int8{Int64: s.anchorID, Valid: true}})
			st.seedConversion(db.IdeaConversion{ItemID: s.itemID, TripID: trip, ItemVersion: 1, IdeaID: 50, IdeaVersion: 1,
				Type: "explore", Title: "Was an idea", AuthorEmail: author})
			before := snapshot(st)
			err := st.InTx(ctx, func(q db.Querier) error {
				if err := write(q, s); err != nil {
					return err
				}
				return errBoom
			})
			if !errors.Is(err, errBoom) {
				t.Fatalf("InTx err = %v, want the forced error", err)
			}
			if after := snapshot(st); after != before {
				t.Errorf("store changed after rollback:\nbefore %s\nafter  %s", before, after)
			}
		})
	}
}

// TestFakeStoreRefusesWhatPostgresRefuses covers the fake's mirrors of the NO ACTION and cascade rules.
func TestFakeStoreRefusesWhatPostgresRefuses(t *testing.T) {
	ctx := context.Background()
	const trip = int64(1)
	st := newFakeStore()
	itemID := st.seedItem(db.Item{TripID: trip, Type: "activity", Title: "Anchor"})
	typeID := st.seedCustomType(db.CustomType{TripID: trip, Name: "T", Icon: "s"})
	st.seedIdea(db.Idea{TripID: trip, Type: "explore", Title: "On item", ItemID: pgtype.Int8{Int64: itemID, Valid: true}})
	st.seedIdea(db.Idea{TripID: trip, Type: "custom", Title: "Typed", CustomTypeID: pgtype.Int8{Int64: typeID, Valid: true}})
	st.seedConversion(db.IdeaConversion{ItemID: itemID, TripID: trip, ItemVersion: 1, IdeaID: 9, IdeaVersion: 1, Type: "explore", Title: "x"})

	if _, err := st.DeleteItem(ctx, db.DeleteItemParams{ID: itemID, TripID: trip}); !errors.Is(err, errItemHasIdeas) {
		t.Errorf("DeleteItem with an attached idea = %v, want the NO ACTION refusal", err)
	}
	if _, err := st.DeleteCustomType(ctx, db.DeleteCustomTypeParams{ID: typeID, TripID: trip}); !errors.Is(err, errTypeReferenced) {
		t.Errorf("DeleteCustomType used by an idea = %v, want the reference refusal", err)
	}
	if n := len(st.ideaRows()); n != 2 {
		t.Errorf("ideas after the refused deletes = %d, want 2", n)
	}

	// Re-attaching first lets the item go, and its conversion record goes with it.
	if _, err := st.ReattachItemIdeas(ctx, db.ReattachItemIdeasParams{TripID: trip, ItemID: pgtype.Int8{Int64: itemID, Valid: true},
		StartDate: pgtype.Date{Time: time.Date(2027, 5, 2, 0, 0, 0, 0, time.UTC), Valid: true}}); err != nil {
		t.Fatalf("ReattachItemIdeas: %v", err)
	}
	if n, err := st.DeleteItem(ctx, db.DeleteItemParams{ID: itemID, TripID: trip}); err != nil || n != 1 {
		t.Fatalf("DeleteItem after the re-attach = %d, %v", n, err)
	}
	if n := len(st.conversionRows()); n != 0 {
		t.Errorf("conversion rows after the item delete = %d, want 0", n)
	}

	// A trip delete takes every idea and conversion record, even ones that reference items and types.
	st.seedTrip(db.Trip{ID: trip, Name: "T", Version: 1})
	if n, err := st.DeleteTrip(ctx, trip); err != nil || n != 1 {
		t.Fatalf("DeleteTrip = %d, %v", n, err)
	}
	if len(st.ideaRows()) != 0 || len(st.conversionRows()) != 0 {
		t.Errorf("trip delete left ideas %v conversions %v", st.ideaRows(), st.conversionRows())
	}
}
