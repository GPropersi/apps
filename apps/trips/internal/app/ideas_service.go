package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

const (
	maxIdeasPerTrip   = 500
	maxIdeaTitleRunes = 120
	maxIdeaNoteRunes  = 500
)

var (
	errTooManyIdeas = errors.New("too many ideas")
	// errAnchorGone is an idea attached to an item that is not (or no longer) an item of the trip.
	errAnchorGone = errors.New("idea anchor gone")

	// ideaTypes is every value an idea's type may hold: the items' types without travel and stay. It equals the
	// ideas_type_check list in migration 00005.
	ideaTypes = []string{"food", "activity", "rest", "explore", "custom"}
)

// ---- request parsing -----------------------------------------------------------------------------------------------------

// ideaRequest is the raw decoded body of an idea write; a nil field means the key was absent. A JSON null on an optional
// field is read like an absent key, so a GET body round-trips as a PUT.
type ideaRequest struct {
	Type         json.RawMessage `json:"type"`
	CustomTypeID json.RawMessage `json:"custom_type_id"`
	Title        json.RawMessage `json:"title"`
	Note         json.RawMessage `json:"note"`
	ItemID       json.RawMessage `json:"item_id"`
	Day          json.RawMessage `json:"day"`
	Version      json.RawMessage `json:"version"`
}

// ideaInput is a validated idea, ready to store. At most one of ItemID and Day is valid (neither: the Anytime list).
type ideaInput struct {
	Type         string
	CustomTypeID pgtype.Int8
	Title        string
	Note         string
	ItemID       pgtype.Int8
	Day          pgtype.Date
}

// rawPresent is true for a key that is present and not JSON null.
func rawPresent(raw json.RawMessage) bool {
	return raw != nil && strings.TrimSpace(string(raw)) != "null"
}

// parseIdeaType reads the type and the custom type id: a built-in type must not carry an id, custom needs one.
func parseIdeaType(req ideaRequest) (string, pgtype.Int8, error) {
	typ, ok := rawString(req.Type)
	if !ok || !slices.Contains(ideaTypes, typ) {
		return "", pgtype.Int8{}, invalid("invalid_type")
	}
	raw := strings.TrimSpace(string(req.CustomTypeID))
	if typ != itemTypeCustom {
		if rawPresent(req.CustomTypeID) {
			return "", pgtype.Int8{}, invalid("invalid_type")
		}
		return typ, pgtype.Int8{}, nil
	}
	id, err := strconv.ParseInt(raw, 10, 64)
	if !rawPresent(req.CustomTypeID) || !integerRE.MatchString(raw) || err != nil || id < 1 {
		return "", pgtype.Int8{}, invalid("invalid_type")
	}
	return typ, pgInt8(id), nil
}

// parseIdeaAttachment reads where the idea sits: an item, a day or neither (Anytime). Both set, or a malformed item id,
// is invalid_attachment; a malformed day is invalid_date.
func parseIdeaAttachment(req ideaRequest) (pgtype.Int8, pgtype.Date, error) {
	if rawPresent(req.ItemID) && rawPresent(req.Day) {
		return pgtype.Int8{}, pgtype.Date{}, invalid("invalid_attachment")
	}
	var item pgtype.Int8
	if rawPresent(req.ItemID) {
		raw := strings.TrimSpace(string(req.ItemID))
		id, err := strconv.ParseInt(raw, 10, 64)
		if !integerRE.MatchString(raw) || err != nil || id < 1 {
			return pgtype.Int8{}, pgtype.Date{}, invalid("invalid_attachment")
		}
		item = pgInt8(id)
	}
	var day pgtype.Date
	if rawPresent(req.Day) {
		s, ok := rawString(req.Day)
		d, okDate := parseDate(s)
		if !ok || !okDate {
			return pgtype.Int8{}, pgtype.Date{}, invalid("invalid_date")
		}
		day = pgDate(d)
	}
	return item, day, nil
}

// parseIdea validates in the fixed precedence invalid_type, invalid_title, invalid_detail, invalid_attachment,
// invalid_date, invalid_version (the pure checks only; the custom type's and the item's existence are the service's). The
// version is returned (and checked) only when needVersion.
func parseIdea(req ideaRequest, needVersion bool) (ideaInput, int64, error) {
	typ, customID, err := parseIdeaType(req)
	if err != nil {
		return ideaInput{}, 0, err
	}
	in := ideaInput{Type: typ, CustomTypeID: customID}

	title, ok := rawString(req.Title)
	title = strings.TrimSpace(title)
	if !ok || utf8.RuneCountInString(title) < 1 || !validText(title, maxIdeaTitleRunes) {
		return ideaInput{}, 0, invalid("invalid_title")
	}
	in.Title = title

	note, _, ok := optField(req.Note)
	if !ok || !validText(note, maxIdeaNoteRunes) {
		return ideaInput{}, 0, invalid("invalid_detail")
	}
	in.Note = note

	if in.ItemID, in.Day, err = parseIdeaAttachment(req); err != nil {
		return ideaInput{}, 0, err
	}

	var version int64
	if needVersion {
		if version, err = parseVersion(req.Version); err != nil {
			return ideaInput{}, 0, err
		}
	}
	return in, version, nil
}

// ---- rights --------------------------------------------------------------------------------------------------------------

// canEditIdea is the one rule for changing or removing an idea, used by the write checks and by the renderer: the actor
// needs the add-idea right, and must be the idea's author (compared lower-cased; a former member's null author never
// matches) or be allowed to edit the plan. Fail closed: anything not listed is false.
func canEditIdea(rl role, actor string, idea db.Idea) bool {
	if !rl.allows(actAddIdea) {
		return false
	}
	actor = strings.ToLower(strings.TrimSpace(actor))
	if actor != "" && idea.AuthorEmail.Valid && strings.ToLower(strings.TrimSpace(idea.AuthorEmail.String)) == actor {
		return true
	}
	return rl.allows(actEditPlan)
}

// ---- the service ---------------------------------------------------------------------------------------------------------

// ideaService is the only path to idea writes. Every write is one transaction that takes the trip-row lock first, so it is
// serialised with item deletes, date changes and type deletes.
type ideaService struct {
	store db.Querier
	tx    Transactor
	log   *slog.Logger
}

func newIdeaService(store db.Querier, tx Transactor, log *slog.Logger) *ideaService {
	return &ideaService{store: store, tx: tx, log: log}
}

func (s *ideaService) logger() *slog.Logger {
	if s.log == nil {
		return slog.Default()
	}
	return s.log
}

// ideaResult is a stored idea with what rendering it needs: the caller's role and email (for can_edit) and the author
// display names. Names is nil when the lookup failed after the write committed; the idea then renders author_name null.
type ideaResult struct {
	Idea  db.Idea
	Role  role
	Actor string
	Names map[string]string
}

// ideaStaleError is a stale save or delete of an idea, before the 409 body is rendered (the names are read after the
// transaction ends, so a failed name lookup cannot turn the conflict into a 500).
type ideaStaleError struct {
	cur      db.Idea
	expected int64
	role     role
}

func (e *ideaStaleError) Error() string { return "idea version conflict" }

// authorNameMap maps each idea author of the trip that has a display name to it, by lower-cased email.
func authorNameMap(ctx context.Context, q db.Querier, tripID int64) (map[string]string, error) {
	rows, err := q.ListIdeaAuthorNames(ctx, tripID)
	if err != nil {
		return nil, err
	}
	names := make(map[string]string, len(rows))
	for _, r := range rows {
		names[strings.ToLower(r.Email)] = r.DisplayName
	}
	return names, nil
}

// namesAfterWrite reads the author names once a write has committed. A failure is logged and answered with no names:
// the write stands, so the caller must not be told it failed.
func (s *ideaService) namesAfterWrite(ctx context.Context, tripID int64) map[string]string {
	names, err := authorNameMap(ctx, s.store, tripID)
	if err != nil {
		s.logger().Error("idea author names read failed", "trip_id", tripID, "class", errClass(err))
		return nil
	}
	return names
}

// settle turns a stale-write error into the rendered 409 error and passes every other error through.
func (s *ideaService) settle(ctx context.Context, actor string, err error) error {
	var stale *ideaStaleError
	if !errors.As(err, &stale) {
		return err
	}
	names := s.namesAfterWrite(ctx, stale.cur.TripID)
	return &recordConflictError{current: ideaOutFor(stale.cur, stale.role, actor, names), kind: "idea", tripID: stale.cur.TripID,
		recordID: stale.cur.ID, expected: stale.expected, currentVersion: stale.cur.Version}
}

// peekIdea reads the trip's idea by id; the bool is false when it does not exist.
func peekIdea(ctx context.Context, q db.Querier, tripID, ideaID int64) (db.Idea, bool, error) {
	i, err := q.GetIdea(ctx, db.GetIdeaParams{TripID: tripID, ID: ideaID})
	if errors.Is(err, pgx.ErrNoRows) {
		return db.Idea{}, false, nil
	}
	return i, err == nil, err
}

// checkIdeaAttachment is the rule part of the attachment: a day inside the trip's dates (outside_trip_dates), an item that
// is an item of this trip (anchor_gone).
func checkIdeaAttachment(ctx context.Context, q db.Querier, trip db.Trip, in ideaInput) error {
	if in.Day.Valid && (in.Day.Time.Before(trip.StartDate.Time) || in.Day.Time.After(trip.EndDate.Time)) {
		return invalid(errOutsideTripCode)
	}
	if in.ItemID.Valid {
		_, found, err := peekItem(ctx, q, trip.ID, in.ItemID.Int64)
		if err != nil {
			return err
		}
		if !found {
			return errAnchorGone
		}
	}
	return nil
}

// CreateIdea checks, in order: authorize (add-idea right, trip row locked), field validation, the custom type, the
// attachment rules, the cap, then the insert. Any member may add one.
func (s *ideaService) CreateIdea(ctx context.Context, actor string, tripID int64, req ideaRequest) (ideaResult, error) {
	var out ideaResult
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		acc, err := authorize(ctx, q, actor, tripID, actAddIdea, true)
		if err != nil {
			return err
		}
		in, _, err := parseIdea(req, false)
		if err != nil {
			return err
		}
		if err := requireCustomType(ctx, q, tripID, in.Type, in.CustomTypeID); err != nil {
			return err
		}
		if err := checkIdeaAttachment(ctx, q, acc.trip, in); err != nil {
			return err
		}
		n, err := q.CountIdeas(ctx, tripID)
		if err != nil {
			return err
		}
		if n >= maxIdeasPerTrip {
			s.logger().Info("idea cap reached", "trip_id", tripID, "count", maxIdeasPerTrip)
			return errTooManyIdeas
		}
		idea, err := q.InsertIdea(ctx, db.InsertIdeaParams{TripID: tripID, Type: in.Type, CustomTypeID: in.CustomTypeID, Title: in.Title,
			Note: in.Note, ItemID: in.ItemID, Day: in.Day, AuthorEmail: pgtype.Text{String: strings.ToLower(actor), Valid: true}})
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

// UpdateIdea is a full replacement. Order: authorize, field validation, the custom type, load (410), version (409), edit
// right (403), attachment rules, write.
func (s *ideaService) UpdateIdea(ctx context.Context, actor string, tripID, ideaID int64, req ideaRequest) (ideaResult, error) {
	var out ideaResult
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		acc, err := authorize(ctx, q, actor, tripID, actAddIdea, true)
		if err != nil {
			return err
		}
		in, expected, err := parseIdea(req, true)
		if err != nil {
			return err
		}
		if err := requireCustomType(ctx, q, tripID, in.Type, in.CustomTypeID); err != nil {
			return err
		}
		cur, err := s.loadEditable(ctx, q, acc.role, actor, tripID, ideaID, expected)
		if err != nil {
			return err
		}
		if err := checkIdeaAttachment(ctx, q, acc.trip, in); err != nil {
			return err
		}
		n, err := q.UpdateIdeaVersioned(ctx, db.UpdateIdeaVersionedParams{Type: in.Type, CustomTypeID: in.CustomTypeID, Title: in.Title,
			Note: in.Note, ItemID: in.ItemID, Day: in.Day, ID: cur.ID, TripID: tripID, ExpectedVersion: expected})
		if err != nil {
			return err
		}
		if n == 0 { // unreachable under the trip lock: the row was just read at this version
			return errItemGone
		}
		idea, err := q.GetIdea(ctx, db.GetIdeaParams{TripID: tripID, ID: ideaID})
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

// DeleteIdea removes an idea. Order: authorize, version syntax, load (410), version (409), edit right (403), delete.
func (s *ideaService) DeleteIdea(ctx context.Context, actor string, tripID, ideaID int64, req ideaRequest) error {
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		acc, err := authorize(ctx, q, actor, tripID, actAddIdea, true)
		if err != nil {
			return err
		}
		expected, err := parseVersion(req.Version)
		if err != nil {
			return err
		}
		if _, err := s.loadEditable(ctx, q, acc.role, actor, tripID, ideaID, expected); err != nil {
			return err
		}
		n, err := q.DeleteIdea(ctx, db.DeleteIdeaParams{ID: ideaID, TripID: tripID})
		if err != nil {
			return err
		}
		if n == 0 { // unreachable under the trip lock
			return errItemGone
		}
		return nil
	})
	return s.settle(ctx, actor, err)
}

// loadEditable loads the idea (410 when missing), compares the version (409) and then requires the edit right (403), in
// that order, so a stale or deleted idea answers before the role does.
func (s *ideaService) loadEditable(ctx context.Context, q db.Querier, rl role, actor string, tripID, ideaID, expected int64) (db.Idea, error) {
	cur, found, err := peekIdea(ctx, q, tripID, ideaID)
	if err != nil {
		return db.Idea{}, err
	}
	if !found {
		return db.Idea{}, errItemGone
	}
	if cur.Version != expected {
		return db.Idea{}, &ideaStaleError{cur: cur, expected: expected, role: rl}
	}
	if !canEditIdea(rl, actor, cur) {
		return db.Idea{}, errRoleDenied
	}
	return cur, nil
}
