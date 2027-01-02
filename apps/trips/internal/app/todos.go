package app

import (
	"errors"
	"net/http"
	"sort"
	"strings"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// todoCadences is the set of cadences a to-do may store. It equals the todos_cadence_check list in 00007_todos.sql (a
// test compares them).
var todoCadences = []string{"daily", "every_few_days", "weekly"}

// cadenceEveryFewDays is the cadence that carries a day count; the count is 2-6 (the todos_cadence_days_check CHECK) and
// reads as defaultCadenceDays when NULL (a rolled-back image may write the cadence without a count).
const (
	cadenceEveryFewDays       = "every_few_days"
	minCadenceDays            = 2
	maxCadenceDays            = 6
	defaultCadenceDays  int16 = 3
)

// formerMember is what a person who left the trip is called where a to-do names them (the finisher of a tick).
const formerMember = "former member"

// ---- JSON shapes -----------------------------------------------------------------------------------------------------------

// todoAssigneeOut is one assignee as shown: name is the display name, else the email's local part; mine is the requester.
type todoAssigneeOut struct {
	Email string `json:"email"`
	Name  string `json:"name"`
	Mine  bool   `json:"mine"`
	// Reminders is "ok" or "none", set only by the reminder decoration (owner and editor actors, never the actor's own row).
	Reminders string `json:"reminders,omitempty"`
}

// todoDoneByOut is who last ticked a to-do; name is "former member" once they left the trip.
type todoDoneByOut struct {
	Name string `json:"name"`
	Mine bool   `json:"mine"`
}

// todoOut is the one rendering of a to-do (view and write answers). Optional fields are null; assignees is never null.
type todoOut struct {
	ID        int64   `json:"id"`
	Version   int64   `json:"version"`
	Title     string  `json:"title"`
	StartDate string  `json:"start_date"`
	DueDate   *string `json:"due_date"`
	Cadence   string  `json:"cadence"`
	// CadenceDays is present only for every_few_days (3 when the stored count is NULL).
	CadenceDays *int16            `json:"cadence_days,omitempty"`
	ItemID      *int64            `json:"item_id"`
	EndDate     string            `json:"end_date"`
	Assignees   []todoAssigneeOut `json:"assignees"`
	Done        bool              `json:"done"`
	DoneBy      *todoDoneByOut    `json:"done_by"`
	DoneAt      *string           `json:"done_at"`
	// SnoozedUntil is the actor's own snooze date, set only by the reminder decoration; omitted when none or past.
	SnoozedUntil *string `json:"snoozed_until,omitempty"`
}

// todoEndDate is the one rule for when a to-do is due: the linked plan's start date (you book before it starts), else the
// due date, else the trip's last day. linked is nil for a to-do with no plan.
func todoEndDate(todo db.Todo, linked *db.Item, trip db.Trip) string {
	switch {
	case linked != nil:
		return linked.StartDate.Time.Format(dateLayout)
	case todo.DueDate.Valid:
		return todo.DueDate.Time.Format(dateLayout)
	}
	return trip.EndDate.Time.Format(dateLayout)
}

// todoPeople is who a to-do's rendering can name: every current member's display name (as typed, "" when none) by email.
type todoPeople map[string]string

// peopleOf builds todoPeople from the trip's member rows.
func peopleOf(rows []db.ListTripMembersRow) todoPeople {
	out := make(todoPeople, len(rows))
	for _, r := range rows {
		out[strings.ToLower(r.Email)] = r.Name
	}
	return out
}

// tickPerson renders a finisher: the markName rule for a current member, the literal former member otherwise.
func tickPerson(people todoPeople, email, actor string) todoDoneByOut {
	name, ok := people[email]
	if !ok {
		return todoDoneByOut{Name: formerMember}
	}
	return todoDoneByOut{Name: markName(name, email), Mine: email == actor}
}

// todoJSON renders a to-do. assignees are the rows of this to-do only (current members, from ListTodoAssignees).
func todoJSON(todo db.Todo, linked *db.Item, trip db.Trip, assignees []db.ListTodoAssigneesRow, people todoPeople, actor string) todoOut {
	out := todoOut{ID: todo.ID, Version: todo.Version, Title: todo.Title, StartDate: todo.StartDate.Time.Format(dateLayout),
		DueDate: dateString(todo.DueDate), Cadence: todo.Cadence, EndDate: todoEndDate(todo, linked, trip), Done: todo.Done,
		Assignees: make([]todoAssigneeOut, 0, len(assignees))}
	if todo.ItemID.Valid {
		id := todo.ItemID.Int64
		out.ItemID = &id
	}
	if todo.Cadence == cadenceEveryFewDays {
		days := defaultCadenceDays
		if todo.CadenceDays.Valid {
			days = todo.CadenceDays.Int16
		}
		out.CadenceDays = &days
	}
	for _, a := range assignees {
		out.Assignees = append(out.Assignees, todoAssigneeOut{Email: a.Email, Name: markName(a.Name, a.Email), Mine: a.Email == actor})
	}
	sort.SliceStable(out.Assignees, func(i, j int) bool {
		a, b := out.Assignees[i], out.Assignees[j]
		if an, bn := strings.ToLower(a.Name), strings.ToLower(b.Name); an != bn {
			return an < bn
		}
		return a.Email < b.Email
	})
	if todo.DoneBy.Valid {
		p := tickPerson(people, todo.DoneBy.String, actor)
		out.DoneBy = &p
	}
	out.DoneAt = stampOf(todo.DoneAt)
	return out
}

// ---- handlers --------------------------------------------------------------------------------------------------------------

func (s *Server) handleTodoCreate(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req todoRequest
	if !decodeObject(w, r, &req) {
		return
	}
	t, err := s.Todos.CreateTodo(r.Context(), email, tripID, req)
	if err != nil {
		s.writeTodoError(w, r, "create todo", err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]todoOut{"todo": t})
}

func (s *Server) handleTodoUpdate(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req todoRequest
	if !decodeObject(w, r, &req) {
		return
	}
	todoID, ok := parseRecordID(w, r, "todoID")
	if !ok {
		return
	}
	t, err := s.Todos.UpdateTodo(r.Context(), email, tripID, todoID, req)
	if err != nil {
		s.writeTodoError(w, r, "update todo", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]todoOut{"todo": t})
}

func (s *Server) handleTodoDelete(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req todoRequest
	if !decodeObject(w, r, &req) {
		return
	}
	todoID, ok := parseRecordID(w, r, "todoID")
	if !ok {
		return
	}
	if err := s.Todos.DeleteTodo(r.Context(), email, tripID, todoID, req); err != nil {
		s.writeTodoError(w, r, "delete todo", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// writeTodoError maps the to-do errors (too many to-dos, an assignee who is not a member) and leaves the rest (gone,
// conflict, anchor gone, validation, role) to writeItemError.
func (s *Server) writeTodoError(w http.ResponseWriter, r *http.Request, op string, err error) {
	var nm *notMemberError
	switch {
	case errors.Is(err, errTooManyTodos):
		writeError(w, http.StatusConflict, "too_many_todos")
	case errors.As(err, &nm):
		writeJSON(w, http.StatusConflict, map[string]any{"error": "not_member", "emails": nm.emails})
	default:
		s.writeItemError(w, r, op, err)
	}
}
