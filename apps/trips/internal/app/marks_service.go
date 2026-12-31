package app

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

const (
	markKindOption = "option"
	markKindIdea   = "idea"
)

// errNotMarkable is an option mark on a plan that is not in a choice (409 not_markable).
var errNotMarkable = errors.New("not markable")

// markRequest is the raw decoded body of PUT /marks; a nil field means the key was absent.
type markRequest struct {
	Kind json.RawMessage `json:"kind"`
	ID   json.RawMessage `json:"id"`
	In   json.RawMessage `json:"in"`
}

// markInput is a validated mark request.
type markInput struct {
	Kind string
	ID   int64
	In   bool
}

// parseMarkInput reads kind ("option" or "idea"), id (a positive integer) and in (a JSON boolean); anything else is
// invalid_mark. A missing "in" is never read as false.
func parseMarkInput(req markRequest) (markInput, error) {
	kind, ok := rawString(req.Kind)
	if !ok || (kind != markKindOption && kind != markKindIdea) {
		return markInput{}, invalid("invalid_mark")
	}
	rawID := strings.TrimSpace(string(req.ID))
	id, err := strconv.ParseInt(rawID, 10, 64)
	if !integerRE.MatchString(rawID) || err != nil || id < 1 {
		return markInput{}, invalid("invalid_mark")
	}
	var in bool
	switch strings.TrimSpace(string(req.In)) {
	case "true":
		in = true
	case "false":
	default:
		return markInput{}, invalid("invalid_mark")
	}
	return markInput{Kind: kind, ID: id, In: in}, nil
}

// markOut is one person's mark as shown: name is the display name, else the email's local part; mine is true for the requester.
type markOut struct {
	Name string `json:"name"`
	Mine bool   `json:"mine"`
}

// viewMarkOut is a mark in the trip view, with its target.
type viewMarkOut struct {
	Kind string `json:"kind"`
	ID   int64  `json:"id"`
	Name string `json:"name"`
	Mine bool   `json:"mine"`
}

// markName is the display name when set, else the part of the email before the @ (never the full address).
func markName(name, email string) string {
	if name != "" {
		return name
	}
	local, _, _ := strings.Cut(email, "@")
	return local
}

// markResult is the target's marks after a write.
type markResult struct {
	Kind  string
	ID    int64
	In    bool
	Marks []markOut
}

// SetMark says "I'm in" (in true) or takes it back (in false) for the actor. One transaction under the trip lock. Both
// directions are idempotent. Saying "in" on an option needs the plan to be in a choice (not_markable); a take-back skips that
// check (the plan may have left its choice, the delete is then a no-op). A missing plan or idea is 410.
func (s *choiceService) SetMark(ctx context.Context, actor string, tripID int64, req markRequest) (markResult, error) {
	var out markResult
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		if _, err := authorize(ctx, q, actor, tripID, actMark, true); err != nil {
			return err
		}
		in, err := parseMarkInput(req)
		if err != nil {
			return err
		}
		var itemID, ideaID pgtype.Int8
		if in.Kind == markKindOption {
			_, found, err := peekItem(ctx, q, tripID, in.ID)
			if err != nil {
				return err
			}
			if !found {
				return errItemGone
			}
			if in.In {
				if _, err := q.GetChoiceOfItem(ctx, db.GetChoiceOfItemParams{TripID: tripID, ItemID: in.ID}); errors.Is(err, pgx.ErrNoRows) {
					return errNotMarkable
				} else if err != nil {
					return err
				}
			}
			itemID = pgInt8(in.ID)
		} else {
			_, found, err := peekIdea(ctx, q, tripID, in.ID)
			if err != nil {
				return err
			}
			if !found {
				return errItemGone
			}
			ideaID = pgInt8(in.ID)
		}
		email := strings.ToLower(actor)
		if in.In {
			_, err = q.InsertMark(ctx, db.InsertMarkParams{TripID: tripID, Email: email, ItemID: itemID, IdeaID: ideaID})
		} else {
			_, err = q.DeleteMark(ctx, db.DeleteMarkParams{TripID: tripID, Email: email, ItemID: itemID, IdeaID: ideaID})
		}
		if err != nil {
			return err
		}
		rows, err := q.ListTargetMarks(ctx, db.ListTargetMarksParams{TripID: tripID, ItemID: itemID, IdeaID: ideaID})
		if err != nil {
			return err
		}
		marks := make([]markOut, 0, len(rows))
		for _, r := range rows {
			marks = append(marks, markOut{Name: markName(r.Name, r.Email), Mine: strings.ToLower(r.Email) == email})
		}
		out = markResult{Kind: in.Kind, ID: in.ID, In: in.In, Marks: marks}
		return nil
	})
	if err != nil {
		return markResult{}, err
	}
	s.logger().Info("mark set", "trip_id", tripID, "kind", out.Kind, "target_id", out.ID, "in", out.In, "marks", len(out.Marks))
	return out, nil
}

// viewChoices returns the trip's choices (options in timeline order, from the already-read items) and the marks of current
// members: option marks only on a plan that is in a choice, idea marks on every idea. Both are never nil.
func viewChoices(ctx context.Context, q db.Querier, tripID int64, actor string, items []db.Item) ([]choiceOut, []viewMarkOut, error) {
	choices, err := q.ListChoices(ctx, tripID)
	if err != nil {
		return nil, nil, err
	}
	opts, err := q.ListChoiceOptions(ctx, tripID)
	if err != nil {
		return nil, nil, err
	}
	byID := make(map[int64]db.Item, len(items))
	for _, it := range items {
		byID[it.ID] = it
	}
	grouped := map[int64][]db.Item{}
	inChoice := map[int64]bool{}
	for _, o := range opts {
		if it, ok := byID[o.ItemID]; ok {
			grouped[o.ChoiceID] = append(grouped[o.ChoiceID], it)
			inChoice[o.ItemID] = true
		}
	}
	outChoices := make([]choiceOut, 0, len(choices))
	for _, c := range choices {
		members := grouped[c.ID]
		sortItemsInTimelineOrder(members)
		outChoices = append(outChoices, choiceResult{Choice: c, ItemIDs: idsOf(members)}.out())
	}
	rows, err := q.ListMarks(ctx, tripID)
	if err != nil {
		return nil, nil, err
	}
	me := strings.ToLower(actor)
	marks := make([]viewMarkOut, 0, len(rows))
	for _, r := range rows {
		m := viewMarkOut{Name: markName(r.Name, r.Email), Mine: strings.ToLower(r.Email) == me}
		switch {
		case r.ItemID.Valid && inChoice[r.ItemID.Int64]:
			m.Kind, m.ID = markKindOption, r.ItemID.Int64
		case r.IdeaID.Valid:
			m.Kind, m.ID = markKindIdea, r.IdeaID.Int64
		default:
			continue
		}
		marks = append(marks, m)
	}
	return outChoices, marks, nil
}
