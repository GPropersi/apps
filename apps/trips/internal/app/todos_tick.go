package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// opIDRE is the shape of a tick's client operation id: 1 to 64 characters of letters, digits, underscore and dash.
var opIDRE = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// doneRequest is the raw body of a tick; a nil field means the key was absent.
type doneRequest struct {
	Done json.RawMessage `json:"done"`
	OpID json.RawMessage `json:"op_id"`
}

// tickState is a to-do's done state as a tick answer shows it.
type tickState struct {
	Done   bool           `json:"done"`
	DoneBy *todoDoneByOut `json:"done_by"`
	DoneAt *string        `json:"done_at"`
}

// tickAnswer is the answer to a tick: the state now, the state before this call and whether this call changed anything.
type tickAnswer struct {
	TodoID   int64          `json:"todo_id"`
	Done     bool           `json:"done"`
	DoneBy   *todoDoneByOut `json:"done_by"`
	DoneAt   *string        `json:"done_at"`
	Previous tickState      `json:"previous"`
	Applied  bool           `json:"applied"`
}

// parseDone reads done as a strict JSON boolean: a missing key, null, a string or a number is invalid_done, never false.
func parseDone(raw json.RawMessage) (bool, error) {
	switch strings.TrimSpace(string(raw)) {
	case "true":
		return true, nil
	case "false":
		return false, nil
	}
	return false, invalid("invalid_done")
}

// parseOpID reads op_id as a string of 1 to 64 characters from [A-Za-z0-9_-].
func parseOpID(raw json.RawMessage) (string, error) {
	s, ok := rawString(raw)
	if !ok || !opIDRE.MatchString(s) {
		return "", invalid("invalid_op_id")
	}
	return s, nil
}

// stampOf renders a stored tick time the way a to-do shows it; nil when unset.
func stampOf(ts pgtype.Timestamptz) *string {
	if !ts.Valid {
		return nil
	}
	s := ts.Time.UTC().Format(time.RFC3339)
	return &s
}

// stateOf renders one done state: who (by the former member rule) and when.
func stateOf(people todoPeople, actor string, done bool, by pgtype.Text, at pgtype.Timestamptz) tickState {
	st := tickState{Done: done, DoneAt: stampOf(at)}
	if by.Valid {
		p := tickPerson(people, by.String, actor)
		st.DoneBy = &p
	}
	return st
}

// answerOf builds the answer from a stored tick row (a replay shows exactly what the first call answered, with names
// resolved now).
func answerOf(k db.TodoTick, people todoPeople, actor string) tickAnswer {
	now := stateOf(people, actor, k.Done, k.DoneBy, k.DoneAt)
	return tickAnswer{TodoID: k.TodoID, Done: now.Done, DoneBy: now.DoneBy, DoneAt: now.DoneAt,
		Previous: stateOf(people, actor, k.PrevDone, k.PrevBy, k.PrevAt), Applied: k.Applied}
}

// SetDone ticks a to-do done or not done for actor. Order after authorize: the to-do (item_gone), done, op_id. The same
// (to-do, actor, op_id) returns the stored answer and writes nothing (only an applied tick stores one; a tick that changes nothing is recomputed). The injected clock decides the last write: a tick
// that changes the state applies unless it is stamped earlier than the stored done_at. A tick never touches version.
func (s *todoService) SetDone(ctx context.Context, actor string, tripID, todoID int64, req doneRequest) (tickAnswer, error) {
	var out tickAnswer
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		if _, err := authorize(ctx, q, actor, tripID, actTick, true); err != nil {
			return err
		}
		cur, found, err := peekTodo(ctx, q, tripID, todoID)
		if err != nil {
			return err
		}
		if !found {
			return errItemGone
		}
		want, err := parseDone(req.Done)
		if err != nil {
			return err
		}
		opID, err := parseOpID(req.OpID)
		if err != nil {
			return err
		}
		members, err := q.ListTripMembers(ctx, tripID)
		if err != nil {
			return err
		}
		people := peopleOf(members)

		prior, err := q.GetTodoTick(ctx, db.GetTodoTickParams{TodoID: todoID, Email: actor, OpID: opID})
		if err == nil {
			out = answerOf(prior, people, actor)
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}

		// Postgres keeps microseconds; compare at that precision so a stored stamp and a new one order the same way.
		now := s.clock.Now(ctx).UTC().Truncate(time.Microsecond)
		applied := want != cur.Done && (!cur.DoneAt.Valid || !now.Before(cur.DoneAt.Time))
		done, by, at := cur.Done, cur.DoneBy, cur.DoneAt
		if applied {
			done = want
			by = pgtype.Text{String: actor, Valid: true}
			at = pgtype.Timestamptz{Time: now, Valid: true}
			n, err := q.SetTodoDone(ctx, db.SetTodoDoneParams{Done: done, DoneBy: by, DoneAt: at, ID: todoID, TripID: tripID})
			if err != nil {
				return err
			}
			if n == 0 { // unreachable under the trip lock
				return errItemGone
			}
		}
		// Only an applied tick leaves a replay record, so history grows with real changes, not with every call.
		if applied {
			if err := q.InsertTodoTick(ctx, db.InsertTodoTickParams{TripID: tripID, TodoID: todoID, Email: actor, OpID: opID,
				WantDone: want, At: pgtype.Timestamptz{Time: now, Valid: true}, Applied: applied, Done: done, DoneBy: by, DoneAt: at,
				PrevDone: cur.Done, PrevBy: cur.DoneBy, PrevAt: cur.DoneAt}); err != nil {
				return err
			}
		}
		tick := db.TodoTick{TodoID: todoID, Applied: applied, Done: done, DoneBy: by, DoneAt: at,
			PrevDone: cur.Done, PrevBy: cur.DoneBy, PrevAt: cur.DoneAt}
		out = answerOf(tick, people, actor)
		s.logger().Info("todo tick", "trip_id", tripID, "todo_id", todoID, "applied", applied)
		return nil
	})
	if err != nil {
		return tickAnswer{}, err
	}
	return out, nil
}

func (s *Server) handleTodoDone(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req doneRequest
	if !decodeObject(w, r, &req) {
		return
	}
	todoID, ok := parseRecordID(w, r, "todoID")
	if !ok {
		return
	}
	ans, err := s.Todos.SetDone(r.Context(), email, tripID, todoID, req)
	if err != nil {
		s.writeTodoError(w, r, "tick todo", err)
		return
	}
	writeJSON(w, http.StatusOK, ans)
}
