package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

const (
	maxTypeNameRunes = 40
	maxTypesPerTrip  = 50
	maxTintValue     = 5
	// typeNameIndex is the unique index on (trip_id, lower(name)) in migration 00004.
	typeNameIndex = "custom_types_trip_name_idx"
)

var (
	errItemGone       = errors.New("item gone")
	errTooManyTypes   = errors.New("too many types")
	errTooManyItems   = errors.New("too many items")
	errDuplicateType  = errors.New("duplicate type")
	builtInTypeLabels = itemTypes[:6]
)

// recordConflictError is a stale save or delete of an item or custom type. current is the stored record, already rendered
// for the 409 body; kind names the record kind in the log ("item" or "type").
type recordConflictError struct {
	current                                    any
	kind                                       string
	tripID, recordID, expected, currentVersion int64
}

func (e *recordConflictError) Error() string { return e.kind + " version conflict" }

// recordsInUseError refuses a change that would leave items stranded: a type still in use, or trip dates that would strand items.
type recordsInUseError struct {
	code  string
	items []itemRef
	ideas []ideaRef
}

// ideaRef names an idea in a refusal body; day is invalid for an item or Anytime idea.
type ideaRef struct {
	ID    int64
	Title string
	Day   pgtype.Date
}

func (e *recordsInUseError) Error() string { return e.code }

// ---- custom type request parsing -----------------------------------------------------------------------------------------

// typeRequest is the raw decoded body of a custom type write; a nil field means the key was absent. A JSON null is read
// like an absent key, so a GET body round-trips as a PUT.
type typeRequest struct {
	Name    json.RawMessage `json:"name"`
	Icon    json.RawMessage `json:"icon"`
	Tint    json.RawMessage `json:"tint"`
	Version json.RawMessage `json:"version"`
}

type typeInput struct {
	Name string
	Icon string
	Tint int16
}

// parseTypeInput validates in the fixed precedence invalid_name, invalid_icon, invalid_tint. Null and absent fail the
// same way (rawString rejects both), each with the field's own code, never invalid_body.
func parseTypeInput(req typeRequest) (typeInput, error) {
	name, ok := rawString(req.Name)
	name = strings.TrimSpace(name)
	if !ok || utf8.RuneCountInString(name) < 1 || utf8.RuneCountInString(name) > maxTypeNameRunes || strings.ContainsRune(name, 0) {
		return typeInput{}, &validationError{code: "invalid_name"}
	}
	icon, ok := rawString(req.Icon)
	if !ok || !slices.Contains(typeIcons, icon) {
		return typeInput{}, &validationError{code: "invalid_icon"}
	}
	rawTint := strings.TrimSpace(string(req.Tint))
	if !integerRE.MatchString(rawTint) {
		return typeInput{}, &validationError{code: "invalid_tint"}
	}
	tint, err := strconv.ParseInt(rawTint, 10, 64)
	if err != nil || tint < 0 || tint > maxTintValue {
		return typeInput{}, &validationError{code: "invalid_tint"}
	}
	return typeInput{Name: name, Icon: icon, Tint: int16(tint)}, nil
}

// isTypeNameViolation reports whether err is the unique-name index refusing a duplicate (SQLSTATE 23505).
func isTypeNameViolation(err error) bool {
	var pe *pgconn.PgError
	return errors.As(err, &pe) && pe.Code == "23505" && pe.ConstraintName == typeNameIndex
}

// ---- the service ---------------------------------------------------------------------------------------------------------

// itemService is the only path to custom type and item reads and writes.
type itemService struct {
	store db.Querier
	tx    Transactor
	log   *slog.Logger
}

func newItemService(store db.Querier, tx Transactor, log *slog.Logger) *itemService {
	return &itemService{store: store, tx: tx, log: log}
}

// ListTypes returns the trip's types in the contract order; any member can read.
func (s *itemService) ListTypes(ctx context.Context, actor string, tripID int64) ([]db.CustomType, error) {
	if _, err := authorize(ctx, s.store, actor, tripID, actRead, false); err != nil {
		return nil, err
	}
	return s.store.ListCustomTypes(ctx, tripID)
}

// tripViewData is everything the timeline page needs for one trip.
type tripViewData struct {
	Trip  tripView
	Items []db.Item
	Types []db.CustomType
	// Members is the people list, owner first, read in the same transaction as the role.
	Members []memberOut
	// Ideas are the trip's ideas in creation order; AuthorNames maps a lower-cased author email to its display name
	// (only authors with a name). Both are read in the same transaction as the role.
	Ideas       []db.Idea
	AuthorNames map[string]string
	// Choices and Marks are read in the same transaction; Marks are those of current members, "mine" computed for the actor.
	Choices []choiceOut
	Marks   []viewMarkOut
	// Todos are every to-do of the trip in id order, rendered for the actor, read in the same transaction.
	Todos []todoOut
}

// viewTodos renders every to-do of the trip for actor: end date per todoEndDate, assignees of current members only.
func viewTodos(ctx context.Context, q db.Querier, actor string, trip db.Trip, items []db.Item) ([]todoOut, error) {
	todos, err := q.ListTodos(ctx, trip.ID)
	if err != nil {
		return nil, err
	}
	out := make([]todoOut, 0, len(todos))
	if len(todos) == 0 {
		return out, nil
	}
	rows, err := q.ListTodoAssignees(ctx, trip.ID)
	if err != nil {
		return nil, err
	}
	byTodo := make(map[int64][]db.ListTodoAssigneesRow, len(todos))
	for _, a := range rows {
		byTodo[a.TodoID] = append(byTodo[a.TodoID], a)
	}
	members, err := q.ListTripMembers(ctx, trip.ID)
	if err != nil {
		return nil, err
	}
	people := peopleOf(members)
	byID := make(map[int64]*db.Item, len(items))
	for i := range items {
		byID[items[i].ID] = &items[i]
	}
	for _, t := range todos {
		var linked *db.Item
		if t.ItemID.Valid {
			linked = byID[t.ItemID.Int64]
		}
		out = append(out, todoJSON(t, linked, trip, byTodo[t.ID], people, actor))
	}
	return out, nil
}

// View authorizes once and then reads the custom types and the items in one transaction. The transaction is READ
// COMMITTED, so the reads may straddle a concurrent write; it is not a snapshot, and the web tolerates the skew.
func (s *itemService) View(ctx context.Context, actor string, tripID int64) (tripViewData, error) {
	var out tripViewData
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		acc, err := authorize(ctx, q, actor, tripID, actRead, false)
		if err != nil {
			return err
		}
		members, err := listMembers(ctx, q, tripID)
		if err != nil {
			return err
		}
		types, err := q.ListCustomTypes(ctx, tripID)
		if err != nil {
			return err
		}
		items, err := q.ListItems(ctx, tripID)
		if err != nil {
			return err
		}
		ideas, err := q.ListIdeas(ctx, tripID)
		if err != nil {
			return err
		}
		names, err := authorNameMap(ctx, q, tripID)
		if err != nil {
			return err
		}
		choices, marks, err := viewChoices(ctx, q, tripID, actor, items)
		if err != nil {
			return err
		}
		todos, err := viewTodos(ctx, q, actor, acc.trip, items)
		if err != nil {
			return err
		}
		out = tripViewData{Trip: tripView{Trip: acc.trip, Role: acc.role}, Items: items, Types: types, Members: members,
			Ideas: ideas, AuthorNames: names, Choices: choices, Marks: marks, Todos: todos}
		return nil
	})
	if err != nil {
		return tripViewData{}, err
	}
	return out, nil
}

// nameTaken reports whether name (already trimmed) equals a built-in label or the name of another type of the trip,
// case-insensitively. The type with id exceptID is left out, so an update may keep or recase its own name.
func nameTaken(name string, types []db.CustomType, exceptID int64) bool {
	lower := strings.ToLower(name)
	if slices.Contains(builtInTypeLabels, lower) {
		return true
	}
	for _, t := range types {
		if t.ID != exceptID && strings.ToLower(t.Name) == lower {
			return true
		}
	}
	return false
}

func (s *itemService) CreateType(ctx context.Context, actor string, tripID int64, req typeRequest) (db.CustomType, error) {
	var out db.CustomType
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		if _, err := authorize(ctx, q, actor, tripID, actEditPlan, true); err != nil {
			return err
		}
		in, err := parseTypeInput(req)
		if err != nil {
			return err
		}
		types, err := q.ListCustomTypes(ctx, tripID)
		if err != nil {
			return err
		}
		if nameTaken(in.Name, types, 0) {
			return errDuplicateType
		}
		if len(types) >= maxTypesPerTrip {
			s.logger().Info("type cap reached", "trip_id", tripID, "count", maxTypesPerTrip)
			return errTooManyTypes
		}
		t, err := q.InsertCustomType(ctx, db.InsertCustomTypeParams{TripID: tripID, Name: in.Name, Icon: in.Icon, Tint: in.Tint})
		if isTypeNameViolation(err) {
			return errDuplicateType
		}
		if err != nil {
			return err
		}
		out = t
		return nil
	})
	if err != nil {
		return db.CustomType{}, err
	}
	return out, nil
}

// typeConflict is the 409 for a type whose stored version differs from the one the caller sent.
func typeConflict(t db.CustomType, expected int64) *recordConflictError {
	return &recordConflictError{current: typeJSON(t), kind: "type", tripID: t.TripID, recordID: t.ID, expected: expected,
		currentVersion: t.Version}
}

// loadType reads the trip's type by id; a missing, deleted or foreign id is errItemGone.
func loadType(ctx context.Context, q db.Querier, tripID, typeID int64) (db.CustomType, error) {
	t, err := q.GetCustomType(ctx, db.GetCustomTypeParams{TripID: tripID, ID: typeID})
	if errors.Is(err, pgx.ErrNoRows) {
		return db.CustomType{}, errItemGone
	}
	return t, err
}

func (s *itemService) UpdateType(ctx context.Context, actor string, tripID, typeID int64, req typeRequest) (db.CustomType, error) {
	var out db.CustomType
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		if _, err := authorize(ctx, q, actor, tripID, actEditPlan, true); err != nil {
			return err
		}
		in, err := parseTypeInput(req)
		if err != nil {
			return err
		}
		expected, err := parseVersion(req.Version)
		if err != nil {
			return err
		}
		cur, err := loadType(ctx, q, tripID, typeID)
		if err != nil {
			return err
		}
		if cur.Version != expected {
			return typeConflict(cur, expected)
		}
		types, err := q.ListCustomTypes(ctx, tripID)
		if err != nil {
			return err
		}
		if nameTaken(in.Name, types, typeID) {
			return errDuplicateType
		}
		t, err := q.UpdateCustomTypeVersioned(ctx, db.UpdateCustomTypeVersionedParams{Name: in.Name, Icon: in.Icon, Tint: in.Tint,
			ID: typeID, TripID: tripID, ExpectedVersion: expected})
		if errors.Is(err, pgx.ErrNoRows) { // unreachable under the trip lock: the row was just read at this version
			return errItemGone
		}
		if isTypeNameViolation(err) {
			return errDuplicateType
		}
		if err != nil {
			return err
		}
		out = t
		return nil
	})
	if err != nil {
		return db.CustomType{}, err
	}
	return out, nil
}

func (s *itemService) DeleteType(ctx context.Context, actor string, tripID, typeID int64, req typeRequest) error {
	return s.tx.InTx(ctx, func(q db.Querier) error {
		if _, err := authorize(ctx, q, actor, tripID, actEditPlan, true); err != nil {
			return err
		}
		expected, err := parseVersion(req.Version)
		if err != nil {
			return err
		}
		cur, err := loadType(ctx, q, tripID, typeID)
		if err != nil {
			return err
		}
		if cur.Version != expected {
			return typeConflict(cur, expected)
		}
		using, err := q.ListItemsUsingType(ctx, db.ListItemsUsingTypeParams{TripID: tripID, CustomTypeID: pgInt8(typeID)})
		if err != nil {
			return err
		}
		usingIdeas, err := q.ListIdeasUsingType(ctx, db.ListIdeasUsingTypeParams{TripID: tripID, CustomTypeID: pgInt8(typeID)})
		if err != nil {
			return err
		}
		if len(using) > 0 || len(usingIdeas) > 0 {
			refs := make([]itemRef, 0, len(using))
			for _, u := range using {
				refs = append(refs, itemRef{ID: u.ID, Title: u.Title, StartDate: u.StartDate, EndDate: u.EndDate})
			}
			ideas := make([]ideaRef, 0, len(usingIdeas))
			for _, u := range usingIdeas {
				ideas = append(ideas, ideaRef{ID: u.ID, Title: u.Title, Day: u.Day})
			}
			return &recordsInUseError{code: "type_in_use", items: refs, ideas: ideas}
		}
		n, err := q.DeleteCustomType(ctx, db.DeleteCustomTypeParams{ID: typeID, TripID: tripID})
		if err != nil {
			return err
		}
		if n == 0 { // unreachable under the trip lock
			return errItemGone
		}
		return nil
	})
}

// ---- item request parsing ------------------------------------------------------------------------------------------------

const (
	maxItemTitleRunes  = 120
	maxItemsPerTrip    = 500
	maxLinkBytes       = 2000
	maxConfirmRunes    = 100
	maxAddressRunes    = 300
	maxCostRunes       = 50
	maxNotesRunes      = 2000
	timeLayout         = "15:04"
	microsPerMinute    = int64(60 * 1000 * 1000)
	itemTypeCustom     = "custom"
	itemTypeTravel     = "travel"
	itemTypeStay       = "stay"
	errOutsideTripCode = "outside_trip_dates"
)

var itemSlots = []string{"morning", "afternoon", "evening"}

// itemRequest is the raw decoded body of an item write; a nil field means the key was absent. A JSON null on an optional
// field is read like an absent key (so a GET body round-trips as a PUT).
type itemRequest struct {
	Type               json.RawMessage `json:"type"`
	CustomTypeID       json.RawMessage `json:"custom_type_id"`
	Title              json.RawMessage `json:"title"`
	StartDate          json.RawMessage `json:"start_date"`
	StartTime          json.RawMessage `json:"start_time"`
	Slot               json.RawMessage `json:"slot"`
	TimeZone           json.RawMessage `json:"time_zone"`
	EndDate            json.RawMessage `json:"end_date"`
	EndTime            json.RawMessage `json:"end_time"`
	EndTimeZone        json.RawMessage `json:"end_time_zone"`
	ConfirmationNumber json.RawMessage `json:"confirmation_number"`
	Address            json.RawMessage `json:"address"`
	Link               json.RawMessage `json:"link"`
	Cost               json.RawMessage `json:"cost"`
	Notes              json.RawMessage `json:"notes"`
	Version            json.RawMessage `json:"version"`
}

// itemInput is a validated item, ready to store.
type itemInput struct {
	Type               string
	CustomTypeID       pgtype.Int8
	Title              string
	StartDate          pgtype.Date
	StartTime          pgtype.Time
	Slot               pgtype.Text
	TimeZone           string
	EndDate            pgtype.Date
	EndTime            pgtype.Time
	EndTimeZone        pgtype.Text
	ConfirmationNumber string
	Address            string
	Link               string
	Cost               string
	Notes              string
}

// optField reads an optional string field: absent and null are "not present" (ok), a string is present, anything else is
// not ok (the caller answers the field's own code).
func optField(raw json.RawMessage) (s string, present, ok bool) {
	if raw == nil || strings.TrimSpace(string(raw)) == "null" {
		return "", false, true
	}
	v, isString := rawString(raw)
	if !isString {
		return "", false, false
	}
	return v, true, true
}

// parseClock reads a strict 24-hour HH:MM (length 5, so 9:30 and 09:30:00 are refused).
func parseClock(s string) (pgtype.Time, bool) {
	if len(s) != len(timeLayout) {
		return pgtype.Time{}, false
	}
	t, err := time.Parse(timeLayout, s)
	if err != nil {
		return pgtype.Time{}, false
	}
	return pgtype.Time{Microseconds: int64(t.Hour()*60+t.Minute()) * microsPerMinute, Valid: true}, true
}

func clockParts(t pgtype.Time) (hour, minute int) {
	mins := int(t.Microseconds / microsPerMinute)
	return mins / 60, mins % 60
}

// instantOf is the wall time (date and clock) in the named zone. A zone that fails to load is never reached with a
// validated input; the UTC fallback only keeps the function total.
func instantOf(d pgtype.Date, c pgtype.Time, zone string) time.Time {
	loc, err := time.LoadLocation(zone)
	if err != nil {
		loc = time.UTC
	}
	h, m := clockParts(c)
	return time.Date(d.Time.Year(), d.Time.Month(), d.Time.Day(), h, m, 0, 0, loc)
}

// validText reports whether s is within maxRunes runes and holds no NUL.
func validText(s string, maxRunes int) bool {
	return utf8.RuneCountInString(s) <= maxRunes && !strings.ContainsRune(s, 0)
}

// validLink accepts an empty link or an absolute http(s) URL with a host, at most maxLinkBytes bytes.
func validLink(s string) bool {
	if s == "" {
		return true
	}
	if len(s) > maxLinkBytes {
		return false
	}
	u, err := url.Parse(s)
	if err != nil {
		return false
	}
	return (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
}

func invalid(code string) error { return &validationError{code: code} }

// parseItem validates in the contract's fixed precedence (the pure checks only; the custom type's existence is the
// service's). defaultZone is used when time_zone is absent or null. The version is returned (and checked) only when needVersion.
func parseItem(req itemRequest, defaultZone string, needVersion bool) (itemInput, int64, error) {
	var in itemInput

	// invalid_type: shape only.
	typ, ok := rawString(req.Type)
	if !ok || !slices.Contains(itemTypes, typ) {
		return in, 0, invalid("invalid_type")
	}
	in.Type = typ
	rawCustom := strings.TrimSpace(string(req.CustomTypeID))
	customPresent := req.CustomTypeID != nil && rawCustom != "null"
	if typ == itemTypeCustom {
		id, err := strconv.ParseInt(rawCustom, 10, 64)
		if !customPresent || !integerRE.MatchString(rawCustom) || err != nil || id < 1 {
			return in, 0, invalid("invalid_type")
		}
		in.CustomTypeID = pgInt8(id)
	} else if customPresent {
		return in, 0, invalid("invalid_type")
	}

	// invalid_title
	title, ok := rawString(req.Title)
	title = strings.TrimSpace(title)
	if !ok || utf8.RuneCountInString(title) < 1 || !validText(title, maxItemTitleRunes) {
		return in, 0, invalid("invalid_title")
	}
	in.Title = title

	// invalid_date
	startS, ok := rawString(req.StartDate)
	start, okStart := parseDate(startS)
	if !ok || !okStart {
		return in, 0, invalid("invalid_date")
	}
	in.StartDate = pgDate(start)
	endS, endPresent, okEnd := optField(req.EndDate)
	if !okEnd {
		return in, 0, invalid("invalid_date")
	}
	var end time.Time
	if endPresent {
		if end, ok = parseDate(endS); !ok {
			return in, 0, invalid("invalid_date")
		}
		in.EndDate = pgDate(end)
	}

	// invalid_time
	startTS, startTPresent, okST := optField(req.StartTime)
	endTS, endTPresent, okET := optField(req.EndTime)
	slotS, slotPresent, okSlot := optField(req.Slot)
	if !okST || !okET {
		return in, 0, invalid("invalid_time")
	}
	if startTPresent {
		if in.StartTime, ok = parseClock(startTS); !ok {
			return in, 0, invalid("invalid_time")
		}
	}
	if endTPresent {
		if in.EndTime, ok = parseClock(endTS); !ok {
			return in, 0, invalid("invalid_time")
		}
	}
	if endTPresent && !startTPresent && typ != itemTypeStay && !(slotPresent || !okSlot) {
		return in, 0, invalid("invalid_time")
	}

	// invalid_slot
	if !okSlot {
		return in, 0, invalid("invalid_slot")
	}
	if slotPresent {
		if !slices.Contains(itemSlots, slotS) || startTPresent || endTPresent || typ == itemTypeStay || typ == itemTypeTravel {
			return in, 0, invalid("invalid_slot")
		}
		in.Slot = pgtype.Text{String: slotS, Valid: true}
	}

	// invalid_zone
	zoneS, zonePresent, okZone := optField(req.TimeZone)
	if !okZone {
		return in, 0, invalid("invalid_zone")
	}
	in.TimeZone = defaultZone
	if zonePresent {
		if in.TimeZone, ok = validZone(zoneS); !ok {
			return in, 0, invalid("invalid_zone")
		}
	}
	endZoneS, endZonePresent, okEndZone := optField(req.EndTimeZone)
	if !okEndZone || (endZonePresent && typ != itemTypeTravel) {
		return in, 0, invalid("invalid_zone")
	}
	if typ == itemTypeTravel {
		endZone := in.TimeZone
		if endZonePresent {
			if endZone, ok = validZone(endZoneS); !ok {
				return in, 0, invalid("invalid_zone")
			}
		}
		in.EndTimeZone = pgtype.Text{String: endZone, Valid: true}
	}

	// invalid_range
	if endPresent && end.Before(start) {
		return in, 0, invalid("invalid_range")
	}
	switch typ {
	case itemTypeStay:
		if !endPresent || !end.After(start) {
			return in, 0, invalid("invalid_range")
		}
	case itemTypeTravel:
		if startTPresent && endTPresent {
			arrivalDate := in.StartDate
			if endPresent {
				arrivalDate = in.EndDate
			}
			if !instantOf(arrivalDate, in.EndTime, in.EndTimeZone.String).After(instantOf(in.StartDate, in.StartTime, in.TimeZone)) {
				return in, 0, invalid("invalid_range")
			}
		}
	default:
		sameDay := !endPresent || end.Equal(start)
		if startTPresent && endTPresent && sameDay && in.EndTime.Microseconds <= in.StartTime.Microseconds {
			return in, 0, invalid("invalid_range")
		}
	}

	// invalid_link, invalid_detail
	var link string
	if link, _, ok = optField(req.Link); !ok || !validLink(link) {
		return in, 0, invalid("invalid_link")
	}
	in.Link = link
	for _, f := range []struct {
		raw      json.RawMessage
		maxRunes int
		dst      *string
	}{{req.ConfirmationNumber, maxConfirmRunes, &in.ConfirmationNumber}, {req.Address, maxAddressRunes, &in.Address},
		{req.Cost, maxCostRunes, &in.Cost}, {req.Notes, maxNotesRunes, &in.Notes}} {
		v, _, okF := optField(f.raw)
		if !okF || !validText(v, f.maxRunes) {
			return in, 0, invalid("invalid_detail")
		}
		*f.dst = v
	}

	var version int64
	if needVersion {
		v, err := parseVersion(req.Version)
		if err != nil {
			return in, 0, err
		}
		version = v
	}
	return in, version, nil
}

// itemWithinTrip is the one inside-the-trip rule: the item's local dates against the trip's dates.
func itemWithinTrip(in itemInput, trip db.Trip) bool {
	last := in.StartDate
	if in.EndDate.Valid {
		last = in.EndDate
	}
	return !in.StartDate.Time.Before(trip.StartDate.Time) && !last.Time.After(trip.EndDate.Time)
}

// ---- item service ----------------------------------------------------------------------------------------------------------

// ListItems returns the trip's items in the contract order; any member can read.
func (s *itemService) ListItems(ctx context.Context, actor string, tripID int64) ([]db.Item, error) {
	if _, err := authorize(ctx, s.store, actor, tripID, actRead, false); err != nil {
		return nil, err
	}
	return s.store.ListItems(ctx, tripID)
}

// requireCustomType is the existence check for an item of type custom: the type must belong to this trip.
func requireCustomType(ctx context.Context, q db.Querier, tripID int64, typ string, customTypeID pgtype.Int8) error {
	if typ != itemTypeCustom {
		return nil
	}
	_, err := q.GetCustomType(ctx, db.GetCustomTypeParams{TripID: tripID, ID: customTypeID.Int64})
	if errors.Is(err, pgx.ErrNoRows) {
		return invalid("invalid_type")
	}
	return err
}

func (s *itemService) CreateItem(ctx context.Context, actor string, tripID int64, req itemRequest) (db.Item, error) {
	var out db.Item
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		acc, err := authorize(ctx, q, actor, tripID, actEditPlan, true)
		if err != nil {
			return err
		}
		in, _, err := parseItem(req, acc.trip.TimeZone, false)
		if err != nil {
			return err
		}
		it, err := insertItemBody(ctx, q, s.logger(), acc.trip, in)
		if err != nil {
			return err
		}
		out = it
		return nil
	})
	if err != nil {
		return db.Item{}, err
	}
	return out, nil
}

// insertItemBody stores a validated item inside the caller's transaction (trip row already locked): the custom type must
// belong to the trip, the item must sit within the trip's dates, and the trip must be under the item cap. CreateItem and
// the idea conversion share it.
func insertItemBody(ctx context.Context, q db.Querier, log *slog.Logger, trip db.Trip, in itemInput) (db.Item, error) {
	if err := requireCustomType(ctx, q, trip.ID, in.Type, in.CustomTypeID); err != nil {
		return db.Item{}, err
	}
	if !itemWithinTrip(in, trip) {
		return db.Item{}, invalid(errOutsideTripCode)
	}
	n, err := q.CountItems(ctx, trip.ID)
	if err != nil {
		return db.Item{}, err
	}
	if n >= maxItemsPerTrip {
		log.Info("item cap reached", "trip_id", trip.ID, "count", maxItemsPerTrip)
		return db.Item{}, errTooManyItems
	}
	return q.InsertItem(ctx, db.InsertItemParams{TripID: trip.ID, Type: in.Type, CustomTypeID: in.CustomTypeID, Title: in.Title,
		StartDate: in.StartDate, StartTime: in.StartTime, Slot: in.Slot, TimeZone: in.TimeZone, EndDate: in.EndDate,
		EndTime: in.EndTime, EndTimeZone: in.EndTimeZone, ConfirmationNumber: in.ConfirmationNumber, Address: in.Address,
		Link: in.Link, Cost: in.Cost, Notes: in.Notes})
}

// itemConflict is the 409 for an item whose stored version differs from the one the caller sent.
func itemConflict(it db.Item, expected int64) *recordConflictError {
	return &recordConflictError{current: itemJSON(it), kind: "item", tripID: it.TripID, recordID: it.ID, expected: expected,
		currentVersion: it.Version}
}

// peekItem reads the trip's item by id; the bool is false when it does not exist (callers answer errItemGone when the
// contract's order reaches the load).
func peekItem(ctx context.Context, q db.Querier, tripID, itemID int64) (db.Item, bool, error) {
	it, err := q.GetItem(ctx, db.GetItemParams{TripID: tripID, ID: itemID})
	if errors.Is(err, pgx.ErrNoRows) {
		return db.Item{}, false, nil
	}
	return it, err == nil, err
}

func (s *itemService) UpdateItem(ctx context.Context, actor string, tripID, itemID int64, req itemRequest) (db.Item, error) {
	var out db.Item
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		acc, err := authorize(ctx, q, actor, tripID, actEditPlan, true)
		if err != nil {
			return err
		}
		// One read serves both the default zone and the later load: the trip lock held since authorize means the row
		// cannot change between the two.
		cur, found, err := peekItem(ctx, q, tripID, itemID)
		if err != nil {
			return err
		}
		zone := acc.trip.TimeZone
		if found {
			zone = cur.TimeZone
		}
		in, expected, err := parseItem(req, zone, true)
		if err != nil {
			return err
		}
		if err := requireCustomType(ctx, q, tripID, in.Type, in.CustomTypeID); err != nil {
			return err
		}
		if !found {
			return errItemGone
		}
		if cur.Version != expected {
			return itemConflict(cur, expected)
		}
		if !itemWithinTrip(in, acc.trip) {
			return invalid(errOutsideTripCode)
		}
		if err := refuseLeavingChoice(ctx, q, tripID, cur, in); err != nil {
			return err
		}
		it, err := q.UpdateItemVersioned(ctx, db.UpdateItemVersionedParams{Type: in.Type, CustomTypeID: in.CustomTypeID,
			Title: in.Title, StartDate: in.StartDate, StartTime: in.StartTime, Slot: in.Slot, TimeZone: in.TimeZone,
			EndDate: in.EndDate, EndTime: in.EndTime, EndTimeZone: in.EndTimeZone, ConfirmationNumber: in.ConfirmationNumber,
			Address: in.Address, Link: in.Link, Cost: in.Cost, Notes: in.Notes, ID: itemID, TripID: tripID, ExpectedVersion: expected})
		if errors.Is(err, pgx.ErrNoRows) { // unreachable under the trip lock: the row was just read at this version
			return errItemGone
		}
		if err != nil {
			return err
		}
		out = it
		return nil
	})
	if err != nil {
		return db.Item{}, err
	}
	return out, nil
}

func (s *itemService) DeleteItem(ctx context.Context, actor string, tripID, itemID int64, req itemRequest) error {
	return s.tx.InTx(ctx, func(q db.Querier) error {
		if _, err := authorize(ctx, q, actor, tripID, actEditPlan, true); err != nil {
			return err
		}
		expected, err := parseVersion(req.Version)
		if err != nil {
			return err
		}
		cur, found, err := peekItem(ctx, q, tripID, itemID)
		if err != nil {
			return err
		}
		if !found {
			return errItemGone
		}
		if cur.Version != expected {
			return itemConflict(cur, expected)
		}
		return deleteItemBody(ctx, q, tripID, cur)
	})
}

// deleteItemBody deletes a loaded item inside the caller's transaction: a choice it belongs to is dissolved or bumped
// first, then its ideas move to the item's start day (the NO ACTION foreign key refuses the delete otherwise), its to-dos
// are unlinked (kept, item_id null, version bumped), so a
// failed delete rolls all of it back.
func deleteItemBody(ctx context.Context, q db.Querier, tripID int64, item db.Item) error {
	if err := leaveChoiceBeforeDelete(ctx, q, tripID, item.ID); err != nil {
		return err
	}
	if _, err := q.ReattachItemIdeas(ctx, db.ReattachItemIdeasParams{StartDate: item.StartDate, TripID: tripID, ItemID: pgInt8(item.ID)}); err != nil {
		return err
	}
	if _, err := q.UnlinkItemTodos(ctx, db.UnlinkItemTodosParams{TripID: tripID, ItemID: pgInt8(item.ID)}); err != nil {
		return err
	}
	n, err := q.DeleteItem(ctx, db.DeleteItemParams{ID: item.ID, TripID: tripID})
	if err != nil {
		return err
	}
	if n == 0 { // unreachable under the trip lock
		return errItemGone
	}
	return nil
}

func (s *itemService) logger() *slog.Logger {
	if s.log == nil {
		return slog.Default()
	}
	return s.log
}
