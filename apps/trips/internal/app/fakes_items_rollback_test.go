package app

import (
	"context"
	"errors"
	"testing"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// TestFakeTxUndoRestoresEveryTypeAndItemWrite runs each type/item write inside InTx, fails the transaction, and checks the
// fake's undo closure put the store back exactly as it was.
func TestFakeTxUndoRestoresEveryTypeAndItemWrite(t *testing.T) {
	errBoom := errors.New("boom")
	const trip = int64(1)
	cases := map[string]func(q db.Querier, typeID, itemID int64) error{
		"InsertCustomType": func(q db.Querier, _, _ int64) error {
			_, err := q.InsertCustomType(context.Background(), db.InsertCustomTypeParams{TripID: trip, Name: "New", Icon: "x", Tint: 1})
			return err
		},
		"UpdateCustomTypeVersioned": func(q db.Querier, typeID, _ int64) error {
			_, err := q.UpdateCustomTypeVersioned(context.Background(), db.UpdateCustomTypeVersionedParams{
				ID: typeID, TripID: trip, ExpectedVersion: 1, Name: "Renamed", Icon: "y", Tint: 2})
			return err
		},
		"DeleteCustomType": func(q db.Querier, typeID, _ int64) error {
			_, err := q.DeleteCustomType(context.Background(), db.DeleteCustomTypeParams{ID: typeID, TripID: trip})
			return err
		},
		"InsertItem": func(q db.Querier, _, _ int64) error {
			_, err := q.InsertItem(context.Background(), db.InsertItemParams{TripID: trip, Type: "activity", Title: "New item"})
			return err
		},
		"UpdateItemVersioned": func(q db.Querier, _, itemID int64) error {
			_, err := q.UpdateItemVersioned(context.Background(), db.UpdateItemVersionedParams{
				ID: itemID, TripID: trip, ExpectedVersion: 1, Type: "activity", Title: "Renamed item"})
			return err
		},
		"DeleteItem": func(q db.Querier, _, itemID int64) error {
			_, err := q.DeleteItem(context.Background(), db.DeleteItemParams{ID: itemID, TripID: trip})
			return err
		},
	}
	for name, write := range cases {
		t.Run(name, func(t *testing.T) {
			st := newFakeStore()
			typeID := st.seedCustomType(db.CustomType{TripID: trip, Name: "Seed", Icon: "s", Tint: 0})
			itemID := st.seedItem(db.Item{TripID: trip, Type: "activity", Title: "Seed item"})
			before := snapshot(st)
			err := st.InTx(context.Background(), func(q db.Querier) error {
				if err := write(q, typeID, itemID); err != nil {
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
