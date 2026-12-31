package app

import (
	"context"
	"encoding/json"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// errUndoUnavailable is an Undo with no conversion record behind the item, or for an item changed since it was converted.
var errUndoUnavailable = errors.New("undo unavailable")

// errUndoInChoice is an Undo of a plan that has been put in a choice since: it stays in the plan.
var errUndoInChoice = errors.New("undo in choice")

// addToPlanRequest is the raw body of "Add to plan". start_date and slot belong to an Anytime idea only.
type addToPlanRequest struct {
	Version   json.RawMessage `json:"version"`
	StartDate json.RawMessage `json:"start_date"`
	Slot      json.RawMessage `json:"slot"`
}

// conversionTarget is where the new item lands: its day, slot and zone, and the anchor the idea is remembered by.
type conversionTarget struct {
	Start        pgtype.Date
	Slot         pgtype.Text
	TimeZone     string
	AnchorItemID pgtype.Int8
	AnchorDay    pgtype.Date
	WasAnytime   bool
}

// resolveConversionTarget applies the conversion rules to the loaded idea. A day idea lands on its day; an item idea on its
// anchor's own start day, slot and zone; an Anytime idea on the body's required start_date and optional slot. start_date or
// slot sent for any other idea is invalid_attachment.
func resolveConversionTarget(ctx context.Context, q db.Querier, trip db.Trip, idea db.Idea, req addToPlanRequest) (conversionTarget, error) {
	anytime := !idea.ItemID.Valid && !idea.Day.Valid
	if !anytime && (rawPresent(req.StartDate) || rawPresent(req.Slot)) {
		return conversionTarget{}, invalid("invalid_attachment")
	}
	switch {
	case idea.Day.Valid:
		return conversionTarget{Start: idea.Day, TimeZone: trip.TimeZone, AnchorDay: idea.Day}, nil
	case idea.ItemID.Valid:
		anchor, found, err := peekItem(ctx, q, trip.ID, idea.ItemID.Int64)
		if err != nil {
			return conversionTarget{}, err
		}
		if !found {
			return conversionTarget{}, errAnchorGone
		}
		return conversionTarget{Start: anchor.StartDate, Slot: anchor.Slot, TimeZone: anchor.TimeZone, AnchorItemID: idea.ItemID,
			AnchorDay: anchor.StartDate}, nil
	}
	startS, ok := rawString(req.StartDate)
	start, okDate := parseDate(startS)
	if !ok || !okDate {
		return conversionTarget{}, invalid("invalid_date")
	}
	out := conversionTarget{Start: pgDate(start), TimeZone: trip.TimeZone, WasAnytime: true}
	slotS, present, okSlot := optField(req.Slot)
	if !okSlot || (present && !slices.Contains(itemSlots, slotS)) {
		return conversionTarget{}, invalid("invalid_slot")
	}
	if present {
		out.Slot = pgtype.Text{String: slotS, Valid: true}
	}
	return out, nil
}

// AddToPlan turns an idea into an item in one transaction: authorize (edit-plan right, trip row locked), version syntax,
// load (410), version (409), the target, the shared item insert (custom type, trip dates, cap), the conversion record that
// Undo reads, then the idea's delete. Any failure rolls all of it back.
func (s *ideaService) AddToPlan(ctx context.Context, actor string, tripID, ideaID int64, req addToPlanRequest) (db.Item, int64, error) {
	var out db.Item
	var cleared int64
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		acc, err := authorize(ctx, q, actor, tripID, actEditPlan, true)
		if err != nil {
			return err
		}
		expected, err := parseVersion(req.Version)
		if err != nil {
			return err
		}
		idea, found, err := peekIdea(ctx, q, tripID, ideaID)
		if err != nil {
			return err
		}
		if !found {
			return errItemGone
		}
		if idea.Version != expected {
			return &ideaStaleError{cur: idea, expected: expected, role: acc.role}
		}
		target, err := resolveConversionTarget(ctx, q, acc.trip, idea, req)
		if err != nil {
			return err
		}
		in := itemInput{Type: idea.Type, CustomTypeID: idea.CustomTypeID, Title: idea.Title, StartDate: target.Start,
			Slot: target.Slot, TimeZone: target.TimeZone, Notes: idea.Note}
		it, err := insertItemBody(ctx, q, s.logger(), acc.trip, in)
		if err != nil {
			return err
		}
		if err := q.InsertIdeaConversion(ctx, db.InsertIdeaConversionParams{ItemID: it.ID, TripID: tripID, ItemVersion: it.Version,
			IdeaID: idea.ID, IdeaVersion: idea.Version, Type: idea.Type, CustomTypeID: idea.CustomTypeID, Title: idea.Title,
			Note: idea.Note, AnchorItemID: target.AnchorItemID, AnchorDay: target.AnchorDay, WasAnytime: target.WasAnytime,
			AuthorEmail: idea.AuthorEmail}); err != nil {
			return err
		}
		// Count the current members' marks before the delete cascades them away.
		marks, err := q.CountIdeaMarks(ctx, db.CountIdeaMarksParams{TripID: tripID, IdeaID: pgInt8(idea.ID)})
		if err != nil {
			return err
		}
		// The idea was peeked under the trip lock above, so the delete cannot miss it.
		if _, err := q.DeleteIdea(ctx, db.DeleteIdeaParams{ID: idea.ID, TripID: tripID}); err != nil {
			return err
		}
		out = it
		cleared = marks
		return nil
	})
	if err != nil {
		return db.Item{}, 0, s.settle(ctx, actor, err)
	}
	return out, cleared, nil
}

// restoredPlacement is where an Undone idea goes back: its original anchor item while that exists, else the anchor's day
// when it is still within the trip's dates, else the Anytime list.
func restoredPlacement(ctx context.Context, q db.Querier, trip db.Trip, c db.IdeaConversion) (pgtype.Int8, pgtype.Date, error) {
	if c.AnchorItemID.Valid {
		_, found, err := peekItem(ctx, q, trip.ID, c.AnchorItemID.Int64)
		if err != nil {
			return pgtype.Int8{}, pgtype.Date{}, err
		}
		if found {
			return c.AnchorItemID, pgtype.Date{}, nil
		}
	}
	if c.AnchorDay.Valid && !c.AnchorDay.Time.Before(trip.StartDate.Time) && !c.AnchorDay.Time.After(trip.EndDate.Time) {
		return pgtype.Int8{}, c.AnchorDay, nil
	}
	return pgtype.Int8{}, pgtype.Date{}, nil
}

// restoredType keeps the idea's type, or falls back to explore when its custom type is gone.
func restoredType(ctx context.Context, q db.Querier, tripID int64, c db.IdeaConversion) (string, pgtype.Int8, error) {
	if c.Type != itemTypeCustom {
		return c.Type, pgtype.Int8{}, nil
	}
	if c.CustomTypeID.Valid {
		_, err := q.GetCustomType(ctx, db.GetCustomTypeParams{TripID: tripID, ID: c.CustomTypeID.Int64})
		if err == nil {
			return c.Type, c.CustomTypeID, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return "", pgtype.Int8{}, err
		}
	}
	return "explore", pgtype.Int8{}, nil
}

// UndoAddToPlan reverses a conversion in one transaction: authorize (edit-plan right, trip row locked), load the item
// (410), load its conversion record and compare versions (409 undo_unavailable), the idea cap (409), then ideas attached to
// the item since move to its day and the item goes (taking the record with it), and the idea returns under its original id.
func (s *ideaService) UndoAddToPlan(ctx context.Context, actor string, tripID, itemID int64) (ideaResult, error) {
	var out ideaResult
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		acc, err := authorize(ctx, q, actor, tripID, actEditPlan, true)
		if err != nil {
			return err
		}
		item, found, err := peekItem(ctx, q, tripID, itemID)
		if err != nil {
			return err
		}
		if !found {
			return errItemGone
		}
		_, inChoice, err := choiceOfItem(ctx, q, tripID, itemID)
		if err != nil {
			return err
		}
		if inChoice {
			s.logger().Info("undo refused", "trip_id", tripID, "item_id", itemID, "reason", "in_choice")
			return errUndoInChoice
		}
		conv, err := q.GetIdeaConversion(ctx, db.GetIdeaConversionParams{TripID: tripID, ItemID: itemID})
		if errors.Is(err, pgx.ErrNoRows) {
			s.logger().Info("undo refused", "trip_id", tripID, "item_id", itemID, "reason", "no_record")
			return errUndoUnavailable
		}
		if err != nil {
			return err
		}
		if item.Version != conv.ItemVersion {
			s.logger().Info("undo refused", "trip_id", tripID, "item_id", itemID, "reason", "item_changed",
				"item_version", item.Version, "recorded_version", conv.ItemVersion)
			return errUndoUnavailable
		}
		n, err := q.CountIdeas(ctx, tripID)
		if err != nil {
			return err
		}
		if n >= maxIdeasPerTrip {
			s.logger().Info("idea cap reached", "trip_id", tripID, "count", maxIdeasPerTrip)
			return errTooManyIdeas
		}
		typ, customID, err := restoredType(ctx, q, tripID, conv)
		if err != nil {
			return err
		}
		itemRef, day, err := restoredPlacement(ctx, q, acc.trip, conv)
		if err != nil {
			return err
		}
		if err := deleteItemBody(ctx, q, tripID, item); err != nil {
			return err
		}
		idea, err := q.InsertIdeaWithID(ctx, db.InsertIdeaWithIDParams{ID: conv.IdeaID, TripID: tripID, Type: typ, CustomTypeID: customID,
			Title: conv.Title, Note: conv.Note, ItemID: itemRef, Day: day, AuthorEmail: conv.AuthorEmail, Version: conv.IdeaVersion + 1})
		if err != nil {
			return err
		}
		out = ideaResult{Idea: idea, Role: acc.role, Actor: actor}
		return nil
	})
	if err != nil {
		return ideaResult{}, s.settle(ctx, actor, err)
	}
	out.Names = s.namesAfterWrite(ctx, tripID)
	return out, nil
}
