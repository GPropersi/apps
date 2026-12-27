package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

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
	builtInTypeLabels = []string{"travel", "stay", "food", "activity", "rest", "explore"}
)

// recordConflictError is a stale save or delete of an item or custom type. current is the stored record, already rendered
// for the 409 body; kind names the record kind in the log ("item" or "type").
type recordConflictError struct {
	current                                    any
	kind                                       string
	tripID, recordID, expected, currentVersion int64
}

func (e *recordConflictError) Error() string { return e.kind + " version conflict" }

// recordsInUseError refuses a change that would leave items stranded: a type still in use, or (Step 4) trip dates.
type recordsInUseError struct {
	code  string
	items []itemRef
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
	if !ok || !containsString(typeIcons, icon) {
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

func containsString(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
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

// nameTaken reports whether name (already trimmed) equals a built-in label or the name of another type of the trip,
// case-insensitively. The type with id exceptID is left out, so an update may keep or recase its own name.
func nameTaken(name string, types []db.CustomType, exceptID int64) bool {
	lower := strings.ToLower(name)
	if containsString(builtInTypeLabels, lower) {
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
		if len(using) > 0 {
			refs := make([]itemRef, 0, len(using))
			for _, u := range using {
				refs = append(refs, itemRef{ID: u.ID, Title: u.Title, StartDate: u.StartDate, EndDate: u.EndDate})
			}
			return &recordsInUseError{code: "type_in_use", items: refs}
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

func (s *itemService) logger() *slog.Logger {
	if s.log == nil {
		return slog.Default()
	}
	return s.log
}
