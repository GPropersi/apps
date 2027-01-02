package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
	"github.com/gpropersi/apps/apps/trips/internal/platform"
)

const (
	maxTodosPerTrip = 500
	// maxTodoTitleRunes is the item title rule: a to-do title is 1 to 120 characters after trimming.
	maxTodoTitleRunes = maxItemTitleRunes
)

var errTooManyTodos = errors.New("too many todos")

// notMemberError refuses an assignee who is not on the trip now; emails names them (lowercase, in request order).
type notMemberError struct{ emails []string }

func (e *notMemberError) Error() string { return "assignee is not a member" }

// todoRequest is the raw decoded body of a to-do write; a nil field means the key was absent. A JSON null on an optional
// field is read like an absent key.
type todoRequest struct {
	Title     json.RawMessage `json:"title"`
	StartDate json.RawMessage `json:"start_date"`
	DueDate   json.RawMessage `json:"due_date"`
	ItemID    json.RawMessage `json:"item_id"`
	Cadence   json.RawMessage `json:"cadence"`
	// CadenceDays is the day count of "every few days" (2-6); valid only when the same request sends that cadence.
	CadenceDays json.RawMessage `json:"cadence_days"`
	Assignees   json.RawMessage `json:"assignees"`
	Version     json.RawMessage `json:"version"`
}

// todoInput is a validated to-do, ready to store. Cadence is "" when the request did not name one; Assignees is nil when it
// did not name any (create then means the actor, update is refused before this point).
type todoInput struct {
	Title     string
	StartDate pgtype.Date
	DueDate   pgtype.Date
	ItemID    pgtype.Int8
	Cadence   string
	// CadenceDays is the request's own count (2-6) when it sent one, else an invalid pgtype.Int2.
	CadenceDays pgtype.Int2
	Assignees   []string
	HasPeople   bool
}

// isNullOrAbsent is true for a missing key and a JSON null.
func isNullOrAbsent(raw json.RawMessage) bool {
	return raw == nil || strings.TrimSpace(string(raw)) == "null"
}

// parseAssignees reads the assignee list: a JSON array of strings, lowercased and trimmed, no blanks, no repeats, at most
// maxTripMembers. Callers decide what an absent or null list means.
func parseAssignees(raw json.RawMessage) ([]string, error) {
	var items []json.RawMessage
	if err := json.Unmarshal(raw, &items); err != nil || items == nil || len(items) > maxTripMembers {
		return nil, invalid("invalid_assignees")
	}
	out := make([]string, 0, len(items))
	for _, it := range items {
		s, ok := rawString(it)
		s = strings.ToLower(strings.TrimSpace(s))
		if !ok || s == "" || strings.ContainsRune(s, 0) || slices.Contains(out, s) {
			return nil, invalid("invalid_assignees")
		}
		out = append(out, s)
	}
	return out, nil
}

// parseTodo validates in the contract's fixed precedence (title, dates, due before start, item id, cadence, assignees,
// then the version when needVersion). Only the pure checks; the plan's and the people's existence are the service's.
func parseTodo(req todoRequest, needVersion bool) (todoInput, int64, error) {
	var in todoInput

	title, ok := rawString(req.Title)
	title = strings.TrimSpace(title)
	if !ok || utf8.RuneCountInString(title) < 1 || !validText(title, maxTodoTitleRunes) {
		return in, 0, invalid("invalid_title")
	}
	in.Title = title

	startS, ok := rawString(req.StartDate)
	start, okStart := parseDate(startS)
	if !ok || !okStart {
		return in, 0, invalid("invalid_date")
	}
	in.StartDate = pgDate(start)
	dueS, duePresent, okDue := optField(req.DueDate)
	if !okDue {
		return in, 0, invalid("invalid_date")
	}
	if duePresent {
		due, okParse := parseDate(dueS)
		if !okParse {
			return in, 0, invalid("invalid_date")
		}
		if due.Before(start) {
			return in, 0, invalid("due_before_start")
		}
		in.DueDate = pgDate(due)
	}

	if !isNullOrAbsent(req.ItemID) {
		raw := strings.TrimSpace(string(req.ItemID))
		id, err := strconv.ParseInt(raw, 10, 64)
		if !integerRE.MatchString(raw) || err != nil || id < 1 {
			return in, 0, invalid("invalid_body")
		}
		in.ItemID = pgInt8(id)
	}

	if !isNullOrAbsent(req.Cadence) {
		c, ok := rawString(req.Cadence)
		if !ok || !slices.Contains(todoCadences, c) {
			return in, 0, invalid("invalid_cadence")
		}
		in.Cadence = c
	}

	if !isNullOrAbsent(req.CadenceDays) {
		raw := strings.TrimSpace(string(req.CadenceDays))
		n, err := strconv.ParseInt(raw, 10, 16)
		if !integerRE.MatchString(raw) || err != nil || n < minCadenceDays || n > maxCadenceDays || in.Cadence != cadenceEveryFewDays {
			return in, 0, invalid("invalid_cadence_days")
		}
		in.CadenceDays = pgtype.Int2{Int16: int16(n), Valid: true}
	}

	if !isNullOrAbsent(req.Assignees) {
		people, err := parseAssignees(req.Assignees)
		if err != nil {
			return in, 0, err
		}
		in.Assignees, in.HasPeople = people, true
	}

	if !needVersion {
		return in, 0, nil
	}
	v, err := parseVersion(req.Version)
	return in, v, err
}

// resolveCadence is the cadence and day count to store: cur is the stored to-do (on create, a zero to-do with the default
// cadence). A request with no cadence keeps both stored values. every_few_days keeps the request's count, else the stored
// count, else the default. Any other cadence stores no count.
func resolveCadence(in todoInput, cur db.Todo) (string, pgtype.Int2) {
	switch in.Cadence {
	case "":
		return cur.Cadence, cur.CadenceDays
	case cadenceEveryFewDays:
		switch {
		case in.CadenceDays.Valid:
			return in.Cadence, in.CadenceDays
		case cur.CadenceDays.Valid:
			return in.Cadence, cur.CadenceDays
		}
		return in.Cadence, pgtype.Int2{Int16: defaultCadenceDays, Valid: true}
	}
	return in.Cadence, pgtype.Int2{}
}

// todoService is the only path to to-do writes. clock stamps ticks; production is time.Now.
type todoService struct {
	store db.Querier
	tx    Transactor
	log   *slog.Logger
	clock platform.Clock
}

// wallClock is the production clock.
var wallClock platform.Clock = platform.ClockFunc(func(context.Context) time.Time { return time.Now() })

func newTodoService(store db.Querier, tx Transactor, log *slog.Logger, clock platform.Clock) *todoService {
	return &todoService{store: store, tx: tx, log: log, clock: clock}
}

func (s *todoService) logger() *slog.Logger {
	if s.log == nil {
		return slog.Default()
	}
	return s.log
}

// todoConflict is the 409 for a to-do whose stored version differs from the one the caller sent.
func todoConflict(tripID int64, current todoOut, expected int64) *recordConflictError {
	return &recordConflictError{current: current, kind: "todo", tripID: tripID, recordID: current.ID, expected: expected,
		currentVersion: current.Version}
}

// peekTodo reads the trip's to-do by id; the bool is false when it does not exist.
func peekTodo(ctx context.Context, q db.Querier, tripID, todoID int64) (db.Todo, bool, error) {
	t, err := q.GetTodo(ctx, db.GetTodoParams{TripID: tripID, ID: todoID})
	if errors.Is(err, pgx.ErrNoRows) {
		return db.Todo{}, false, nil
	}
	return t, err == nil, err
}

// linkedItem reads the plan a to-do is tied to; nil when it has none (a to-do's item_id never points outside its trip).
func linkedItem(ctx context.Context, q db.Querier, tripID int64, itemID pgtype.Int8) (*db.Item, error) {
	if !itemID.Valid {
		return nil, nil
	}
	it, err := q.GetItem(ctx, db.GetItemParams{TripID: tripID, ID: itemID.Int64})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &it, nil
}

// renderTodo loads what one to-do's answer names (its plan, its assignees, the members) and renders it for actor.
// The assignee read covers the whole trip on purpose: the to-do count is capped at 500 per trip, so it stays small.
func renderTodo(ctx context.Context, q db.Querier, actor string, trip db.Trip, todo db.Todo) (todoOut, error) {
	linked, err := linkedItem(ctx, q, trip.ID, todo.ItemID)
	if err != nil {
		return todoOut{}, err
	}
	all, err := q.ListTodoAssignees(ctx, trip.ID)
	if err != nil {
		return todoOut{}, err
	}
	mine := make([]db.ListTodoAssigneesRow, 0, len(all))
	for _, a := range all {
		if a.TodoID == todo.ID {
			mine = append(mine, a)
		}
	}
	members, err := q.ListTripMembers(ctx, trip.ID)
	if err != nil {
		return todoOut{}, err
	}
	return todoJSON(todo, linked, trip, mine, peopleOf(members), actor), nil
}

// requireAnchor refuses a plan link that is not an item of this trip.
func requireAnchor(ctx context.Context, q db.Querier, tripID int64, itemID pgtype.Int8) error {
	if !itemID.Valid {
		return nil
	}
	_, err := q.GetItem(ctx, db.GetItemParams{TripID: tripID, ID: itemID.Int64})
	if errors.Is(err, pgx.ErrNoRows) {
		return errAnchorGone
	}
	return err
}

// requireMembers refuses assignees who are not on the trip now, naming them all.
func requireMembers(ctx context.Context, q db.Querier, tripID int64, emails []string) error {
	rows, err := q.ListTripMembers(ctx, tripID)
	if err != nil {
		return err
	}
	people := peopleOf(rows)
	var missing []string
	for _, e := range emails {
		if _, ok := people[e]; !ok {
			missing = append(missing, e)
		}
	}
	if len(missing) > 0 {
		return &notMemberError{emails: missing}
	}
	return nil
}

// replaceAssignees stores exactly emails as the to-do's assignees.
func replaceAssignees(ctx context.Context, q db.Querier, tripID, todoID int64, emails []string) error {
	if _, err := q.DeleteTodoAssignees(ctx, db.DeleteTodoAssigneesParams{TodoID: todoID, TripID: tripID}); err != nil {
		return err
	}
	for _, e := range emails {
		if err := q.InsertTodoAssignee(ctx, db.InsertTodoAssigneeParams{TodoID: todoID, TripID: tripID, Email: e}); err != nil {
			return err
		}
	}
	return nil
}

// CreateTodo adds a to-do. Order after authorize: field validation, anchor_gone, not_member, too_many_todos. Absent
// assignees means the actor; a present list (even empty) is used as is.
func (s *todoService) CreateTodo(ctx context.Context, actor string, tripID int64, req todoRequest) (todoOut, error) {
	var out todoOut
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		acc, err := authorize(ctx, q, actor, tripID, actEditPlan, true)
		if err != nil {
			return err
		}
		in, _, err := parseTodo(req, false)
		if err != nil {
			return err
		}
		people := in.Assignees
		if !in.HasPeople {
			people = []string{actor}
		}
		if err := requireAnchor(ctx, q, tripID, in.ItemID); err != nil {
			return err
		}
		if err := requireMembers(ctx, q, tripID, people); err != nil {
			return err
		}
		n, err := q.CountTodos(ctx, tripID)
		if err != nil {
			return err
		}
		if n >= maxTodosPerTrip {
			s.logger().Info("todo cap reached", "trip_id", tripID, "count", maxTodosPerTrip)
			return errTooManyTodos
		}
		cadence, days := resolveCadence(in, db.Todo{Cadence: todoCadences[0]})
		todo, err := q.InsertTodo(ctx, db.InsertTodoParams{TripID: tripID, ItemID: in.ItemID, Title: in.Title,
			StartDate: in.StartDate, DueDate: in.DueDate, Cadence: cadence, CadenceDays: days})
		if err != nil {
			return err
		}
		if err := replaceAssignees(ctx, q, tripID, todo.ID, people); err != nil {
			return err
		}
		out, err = renderTodo(ctx, q, actor, acc.trip, todo)
		return err
	})
	if err != nil {
		return todoOut{}, err
	}
	return out, nil
}

// UpdateTodo replaces a to-do's fields and assignees under a version check. Order after authorize: field validation and
// the version shape, item_gone, version_conflict, anchor_gone, not_member. Absent cadence keeps the stored one; assignees
// are required (a full replacement). A tick never passes through here.
func (s *todoService) UpdateTodo(ctx context.Context, actor string, tripID, todoID int64, req todoRequest) (todoOut, error) {
	var out todoOut
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		acc, err := authorize(ctx, q, actor, tripID, actEditPlan, true)
		if err != nil {
			return err
		}
		in, expected, err := parseTodo(req, true)
		if err != nil {
			return err
		}
		if !in.HasPeople {
			return invalid("invalid_assignees")
		}
		cur, found, err := peekTodo(ctx, q, tripID, todoID)
		if err != nil {
			return err
		}
		if !found {
			return errItemGone
		}
		if cur.Version != expected {
			current, err := renderTodo(ctx, q, actor, acc.trip, cur)
			if err != nil {
				return err
			}
			return todoConflict(tripID, current, expected)
		}
		if err := requireAnchor(ctx, q, tripID, in.ItemID); err != nil {
			return err
		}
		if err := requireMembers(ctx, q, tripID, in.Assignees); err != nil {
			return err
		}
		cadence, days := resolveCadence(in, cur)
		todo, err := q.UpdateTodoVersioned(ctx, db.UpdateTodoVersionedParams{ItemID: in.ItemID, Title: in.Title,
			StartDate: in.StartDate, DueDate: in.DueDate, Cadence: cadence, CadenceDays: days, ID: todoID, TripID: tripID, ExpectedVersion: expected})
		if errors.Is(err, pgx.ErrNoRows) { // unreachable under the trip lock: the row was just read at this version
			return errItemGone
		}
		if err != nil {
			return err
		}
		if err := replaceAssignees(ctx, q, tripID, todoID, in.Assignees); err != nil {
			return err
		}
		if _, err := q.DeleteUnassignedSnoozes(ctx, db.DeleteUnassignedSnoozesParams{TodoID: todoID, TripID: tripID}); err != nil {
			return err
		}
		out, err = renderTodo(ctx, q, actor, acc.trip, todo)
		return err
	})
	if err != nil {
		return todoOut{}, err
	}
	return out, nil
}

// DeleteTodo removes a to-do (its assignees and ticks go with it) under a version check.
func (s *todoService) DeleteTodo(ctx context.Context, actor string, tripID, todoID int64, req todoRequest) error {
	return s.tx.InTx(ctx, func(q db.Querier) error {
		acc, err := authorize(ctx, q, actor, tripID, actEditPlan, true)
		if err != nil {
			return err
		}
		expected, err := parseVersion(req.Version)
		if err != nil {
			return err
		}
		cur, found, err := peekTodo(ctx, q, tripID, todoID)
		if err != nil {
			return err
		}
		if !found {
			return errItemGone
		}
		if cur.Version != expected {
			current, err := renderTodo(ctx, q, actor, acc.trip, cur)
			if err != nil {
				return err
			}
			return todoConflict(tripID, current, expected)
		}
		n, err := q.DeleteTodo(ctx, db.DeleteTodoParams{ID: todoID, TripID: tripID})
		if err != nil {
			return err
		}
		if n == 0 { // unreachable under the trip lock
			return errItemGone
		}
		return nil
	})
}
