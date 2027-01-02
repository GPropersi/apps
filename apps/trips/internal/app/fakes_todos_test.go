package app

import (
	"context"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// ---- to-dos, assignees and ticks on the live store (each call takes mu for itself) --------------------------------------
// Mirrored from the schema (00007_todos.sql): the cascades (a deleted to-do takes its assignees and ticks, a deleted trip
// all three tables), ON DELETE SET NULL (item_id) on a deleted plan (the to-do and its trip_id stay), the primary key on
// todo_assignees(todo_id, email), the unique tick key (todo_id, email, op_id) and the CHECKs that a handler could trip
// (title length, date order, cadence, the 2-6 day count, lowercase email, op id length, the done pair). NOT mirrored (test_image.sh proves
// them on real Postgres): the composite foreign key that keeps item_id inside the trip. failTodoStore fails every query of
// the three tables; failTodoAssigneeStore only the assignee ones; failTodoListStore only ListTodos. An undo re-appends, so
// readers sort.

func todoCheckViolation(name string) error {
	return &pgconn.PgError{Code: "23514", ConstraintName: name}
}

// todoFKViolation is the composite foreign key (todo_id, trip_id) to todos(id, trip_id): the to-do must exist in that trip.
func (s *fakeStore) todoFKViolationLocked(todoID, tripID int64, constraint string) error {
	for _, t := range s.todos {
		if t.ID == todoID && t.TripID == tripID {
			return nil
		}
	}
	return &pgconn.PgError{Code: "23503", ConstraintName: constraint}
}

var (
	errTodoAssigneeExists = &pgconn.PgError{Code: "23505", ConstraintName: "todo_assignees_pkey"}
	errTodoTickExists     = &pgconn.PgError{Code: "23505", ConstraintName: "todo_ticks_key"}
)

// validCadence is the set the cadence CHECK allows.
func validCadence(c string) bool { return slices.Contains(todoCadences, c) }

// checkTodoFields returns the CHECK violation the row would raise, or nil.
func checkTodoFields(title string, start, due pgtype.Date, cadence string, days pgtype.Int2) error {
	if days.Valid && (days.Int16 < minCadenceDays || days.Int16 > maxCadenceDays) {
		return todoCheckViolation("todos_cadence_days_check")
	}
	if n := utf8.RuneCountInString(title); n < 1 || n > 120 {
		return todoCheckViolation("todos_title_check")
	}
	if due.Valid && start.Valid && due.Time.Before(start.Time) {
		return todoCheckViolation("todos_due_check")
	}
	if !validCadence(cadence) {
		return todoCheckViolation("todos_cadence_check")
	}
	return nil
}

func (s *fakeStore) ListTodos(_ context.Context, tripID int64) ([]db.Todo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTodoStore != nil {
		return nil, s.failTodoStore
	}
	if s.failTodoListStore != nil {
		return nil, s.failTodoListStore
	}
	out := []db.Todo{}
	for _, t := range s.todos {
		if t.TripID == tripID {
			out = append(out, t)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

func (s *fakeStore) GetTodo(_ context.Context, arg db.GetTodoParams) (db.Todo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTodoStore != nil {
		return db.Todo{}, s.failTodoStore
	}
	for _, t := range s.todos {
		if t.ID == arg.ID && t.TripID == arg.TripID {
			return t, nil
		}
	}
	return db.Todo{}, pgx.ErrNoRows
}

func (s *fakeStore) CountTodos(_ context.Context, tripID int64) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTodoStore != nil {
		return 0, s.failTodoStore
	}
	var n int64
	for _, t := range s.todos {
		if t.TripID == tripID {
			n++
		}
	}
	return n, nil
}

func (s *fakeStore) InsertTodo(_ context.Context, arg db.InsertTodoParams) (db.Todo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, _, err := s.insertTodoLocked(arg)
	return row, err
}

func (s *fakeStore) insertTodoLocked(arg db.InsertTodoParams) (db.Todo, undo, error) {
	if s.failTodoStore != nil {
		return db.Todo{}, nil, s.failTodoStore
	}
	if err := checkTodoFields(arg.Title, arg.StartDate, arg.DueDate, arg.Cadence, arg.CadenceDays); err != nil {
		return db.Todo{}, nil, err
	}
	s.nextTodoID++
	t := db.Todo{ID: s.nextTodoID, TripID: arg.TripID, ItemID: arg.ItemID, Title: arg.Title, StartDate: arg.StartDate,
		DueDate: arg.DueDate, Cadence: arg.Cadence, CadenceDays: arg.CadenceDays, Version: 1, CreatedAt: now(), UpdatedAt: now()}
	s.todos = append(s.todos, t)
	return t, func() { s.removeTodoRowLocked(t.ID) }, nil
}

func (s *fakeStore) removeTodoRowLocked(id int64) {
	for i, t := range s.todos {
		if t.ID == id {
			s.todos = append(s.todos[:i], s.todos[i+1:]...)
			return
		}
	}
}

func (s *fakeStore) restoreTodoLocked(prev db.Todo) {
	for i := range s.todos {
		if s.todos[i].ID == prev.ID {
			s.todos[i] = prev
		}
	}
}

func (s *fakeStore) UpdateTodoVersioned(_ context.Context, arg db.UpdateTodoVersionedParams) (db.Todo, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, _, err := s.updateTodoLocked(arg)
	return row, err
}

// updateTodoLocked is the versioned update: a stale version or a missing row is pgx.ErrNoRows, as with the real :one query.
func (s *fakeStore) updateTodoLocked(arg db.UpdateTodoVersionedParams) (db.Todo, undo, error) {
	if s.failTodoStore != nil {
		return db.Todo{}, nil, s.failTodoStore
	}
	for i, t := range s.todos {
		if t.ID != arg.ID || t.TripID != arg.TripID || t.Version != arg.ExpectedVersion {
			continue
		}
		if err := checkTodoFields(arg.Title, arg.StartDate, arg.DueDate, arg.Cadence, arg.CadenceDays); err != nil {
			return db.Todo{}, nil, err
		}
		prev := t
		t.ItemID, t.Title, t.StartDate, t.DueDate, t.Cadence = arg.ItemID, arg.Title, arg.StartDate, arg.DueDate, arg.Cadence
		t.CadenceDays = arg.CadenceDays
		t.Version++
		t.UpdatedAt = now()
		s.todos[i] = t
		return t, func() { s.restoreTodoLocked(prev) }, nil
	}
	return db.Todo{}, nil, pgx.ErrNoRows
}

func (s *fakeStore) DeleteTodo(_ context.Context, arg db.DeleteTodoParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteTodoLocked(arg)
	return n, err
}

// deleteTodoLocked deletes the to-do and, by the cascade, its assignees and ticks.
func (s *fakeStore) deleteTodoLocked(arg db.DeleteTodoParams) (int64, undo, error) {
	if s.failTodoStore != nil {
		return 0, nil, s.failTodoStore
	}
	for _, t := range s.todos {
		if t.ID != arg.ID || t.TripID != arg.TripID {
			continue
		}
		match := func(tripID, todoID int64) bool { return todoID == t.ID && tripID == t.TripID }
		goneAss, goneTicks := s.removeTodoChildrenLocked(match)
		undoReminderRows := s.cascadeTodoReminderRowsLocked(match)
		s.removeTodoRowLocked(t.ID)
		return 1, func() {
			undoReminderRows()
			s.todos = append(s.todos, t)
			s.todoAssignees = append(s.todoAssignees, goneAss...)
			s.todoTicks = append(s.todoTicks, goneTicks...)
		}, nil
	}
	return 0, nil, nil
}

// removeTodoChildrenLocked removes the assignee and tick rows whose (trip, to-do) match and returns them.
func (s *fakeStore) removeTodoChildrenLocked(match func(tripID, todoID int64) bool) ([]db.TodoAssignee, []db.TodoTick) {
	var goneAss []db.TodoAssignee
	keptAss := s.todoAssignees[:0:0]
	for _, a := range s.todoAssignees {
		if match(a.TripID, a.TodoID) {
			goneAss = append(goneAss, a)
		} else {
			keptAss = append(keptAss, a)
		}
	}
	s.todoAssignees = keptAss
	var goneTicks []db.TodoTick
	keptTicks := s.todoTicks[:0:0]
	for _, k := range s.todoTicks {
		if match(k.TripID, k.TodoID) {
			goneTicks = append(goneTicks, k)
		} else {
			keptTicks = append(keptTicks, k)
		}
	}
	s.todoTicks = keptTicks
	return goneAss, goneTicks
}

func (s *fakeStore) UnlinkItemTodos(_ context.Context, arg db.UnlinkItemTodosParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.unlinkItemTodosLocked(arg)
	return n, err
}

// unlinkItemTodosLocked clears item_id and bumps the version of the item's to-dos.
func (s *fakeStore) unlinkItemTodosLocked(arg db.UnlinkItemTodosParams) (int64, undo, error) {
	if s.failTodoStore != nil {
		return 0, nil, s.failTodoStore
	}
	var prevs []db.Todo
	for i, t := range s.todos {
		if t.TripID == arg.TripID && t.ItemID.Valid && arg.ItemID.Valid && t.ItemID.Int64 == arg.ItemID.Int64 {
			prevs = append(prevs, t)
			t.ItemID = pgtype.Int8{}
			t.Version++
			t.UpdatedAt = now()
			s.todos[i] = t
		}
	}
	return int64(len(prevs)), func() {
		for _, p := range prevs {
			s.restoreTodoLocked(p)
		}
	}, nil
}

func (s *fakeStore) SetTodoDone(_ context.Context, arg db.SetTodoDoneParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.setTodoDoneLocked(arg)
	return n, err
}

// setTodoDoneLocked writes done, done_by and done_at only (never version), enforcing the done-pair CHECK.
func (s *fakeStore) setTodoDoneLocked(arg db.SetTodoDoneParams) (int64, undo, error) {
	if s.failTodoStore != nil {
		return 0, nil, s.failTodoStore
	}
	if arg.DoneBy.Valid != arg.DoneAt.Valid {
		return 0, nil, todoCheckViolation("todos_done_pair_check")
	}
	for i, t := range s.todos {
		if t.ID != arg.ID || t.TripID != arg.TripID {
			continue
		}
		prev := t
		t.Done, t.DoneBy, t.DoneAt = arg.Done, arg.DoneBy, arg.DoneAt
		s.todos[i] = t
		return 1, func() { s.restoreTodoLocked(prev) }, nil
	}
	return 0, nil, nil
}

// ---- assignees -----------------------------------------------------------------------------------------------------------

func (s *fakeStore) ListTodoAssignees(_ context.Context, tripID int64) ([]db.ListTodoAssigneesRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTodoStore != nil {
		return nil, s.failTodoStore
	}
	if s.failTodoAssigneeStore != nil {
		return nil, s.failTodoAssigneeStore
	}
	out := []db.ListTodoAssigneesRow{}
	for _, a := range s.todoAssignees {
		if a.TripID == tripID && s.isTripMemberLocked(tripID, a.Email) {
			out = append(out, db.ListTodoAssigneesRow{TodoID: a.TodoID, Email: a.Email, Name: s.personSettings[a.Email].DisplayName})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].TodoID != out[j].TodoID {
			return out[i].TodoID < out[j].TodoID
		}
		return out[i].Email < out[j].Email
	})
	return out, nil
}

func (s *fakeStore) DeleteTodoAssignees(_ context.Context, arg db.DeleteTodoAssigneesParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteTodoAssigneesLocked(arg)
	return n, err
}

func (s *fakeStore) deleteTodoAssigneesLocked(arg db.DeleteTodoAssigneesParams) (int64, undo, error) {
	return s.deleteAssigneesLocked(func(a db.TodoAssignee) bool { return a.TripID == arg.TripID && a.TodoID == arg.TodoID })
}

func (s *fakeStore) deleteAssigneesLocked(drop func(db.TodoAssignee) bool) (int64, undo, error) {
	if s.failTodoStore != nil {
		return 0, nil, s.failTodoStore
	}
	if s.failTodoAssigneeStore != nil {
		return 0, nil, s.failTodoAssigneeStore
	}
	var gone []db.TodoAssignee
	kept := s.todoAssignees[:0:0]
	for _, a := range s.todoAssignees {
		if drop(a) {
			gone = append(gone, a)
		} else {
			kept = append(kept, a)
		}
	}
	s.todoAssignees = kept
	return int64(len(gone)), func() { s.todoAssignees = append(s.todoAssignees, gone...) }, nil
}

func (s *fakeStore) InsertTodoAssignee(_ context.Context, arg db.InsertTodoAssigneeParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.insertTodoAssigneeLocked(arg)
	return err
}

func (s *fakeStore) insertTodoAssigneeLocked(arg db.InsertTodoAssigneeParams) (undo, error) {
	if s.failTodoStore != nil {
		return nil, s.failTodoStore
	}
	if s.failTodoAssigneeStore != nil {
		return nil, s.failTodoAssigneeStore
	}
	if arg.Email == "" || arg.Email != strings.ToLower(arg.Email) {
		return nil, todoCheckViolation("todo_assignees_email_check")
	}
	if err := s.todoFKViolationLocked(arg.TodoID, arg.TripID, "todo_assignees_todo_fkey"); err != nil {
		return nil, err
	}
	for _, a := range s.todoAssignees {
		if a.TodoID == arg.TodoID && a.Email == arg.Email {
			return nil, errTodoAssigneeExists
		}
	}
	a := db.TodoAssignee{TodoID: arg.TodoID, TripID: arg.TripID, Email: arg.Email}
	s.todoAssignees = append(s.todoAssignees, a)
	return func() {
		s.deleteAssigneesNoFailLocked(func(x db.TodoAssignee) bool { return x.TodoID == a.TodoID && x.Email == a.Email })
	}, nil
}

// deleteAssigneesNoFailLocked is the undo body: it never consults the fail switches.
func (s *fakeStore) deleteAssigneesNoFailLocked(drop func(db.TodoAssignee) bool) {
	kept := s.todoAssignees[:0:0]
	for _, a := range s.todoAssignees {
		if !drop(a) {
			kept = append(kept, a)
		}
	}
	s.todoAssignees = kept
}

func (s *fakeStore) DeleteMemberAssignees(_ context.Context, arg db.DeleteMemberAssigneesParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteMemberAssigneesLocked(arg)
	return n, err
}

func (s *fakeStore) deleteMemberAssigneesLocked(arg db.DeleteMemberAssigneesParams) (int64, undo, error) {
	email := strings.ToLower(arg.Email)
	return s.deleteAssigneesLocked(func(a db.TodoAssignee) bool { return a.TripID == arg.TripID && a.Email == email })
}

// ---- ticks ---------------------------------------------------------------------------------------------------------------

func (s *fakeStore) GetTodoTick(_ context.Context, arg db.GetTodoTickParams) (db.TodoTick, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTodoStore != nil {
		return db.TodoTick{}, s.failTodoStore
	}
	for _, k := range s.todoTicks {
		if k.TodoID == arg.TodoID && k.Email == arg.Email && k.OpID == arg.OpID {
			return k, nil
		}
	}
	return db.TodoTick{}, pgx.ErrNoRows
}

func (s *fakeStore) InsertTodoTick(_ context.Context, arg db.InsertTodoTickParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.insertTodoTickLocked(arg)
	return err
}

func (s *fakeStore) insertTodoTickLocked(arg db.InsertTodoTickParams) (undo, error) {
	if s.failTodoStore != nil {
		return nil, s.failTodoStore
	}
	if n := utf8.RuneCountInString(arg.OpID); n < 1 || n > 64 { // length() counts characters, not bytes
		return nil, todoCheckViolation("todo_ticks_op_id_check")
	}
	if err := s.todoFKViolationLocked(arg.TodoID, arg.TripID, "todo_ticks_todo_fkey"); err != nil {
		return nil, err
	}
	for _, k := range s.todoTicks {
		if k.TodoID == arg.TodoID && k.Email == arg.Email && k.OpID == arg.OpID {
			return nil, errTodoTickExists
		}
	}
	s.nextTickID++
	k := db.TodoTick{ID: s.nextTickID, TripID: arg.TripID, TodoID: arg.TodoID, Email: arg.Email, OpID: arg.OpID,
		WantDone: arg.WantDone, At: arg.At, Applied: arg.Applied, Done: arg.Done, DoneBy: arg.DoneBy, DoneAt: arg.DoneAt,
		PrevDone: arg.PrevDone, PrevBy: arg.PrevBy, PrevAt: arg.PrevAt}
	s.todoTicks = append(s.todoTicks, k)
	return func() {
		kept := s.todoTicks[:0:0]
		for _, x := range s.todoTicks {
			if x.ID != k.ID {
				kept = append(kept, x)
			}
		}
		s.todoTicks = kept
	}, nil
}

// ---- cascades of other tables' deletes -----------------------------------------------------------------------------------

// setNullItemTodosLocked mirrors ON DELETE SET NULL (item_id): a deleted plan keeps its to-dos (trip_id stays) with no
// version bump (the service unlinks explicitly first; this is the safety net for an older image).
func (s *fakeStore) setNullItemTodosLocked(tripID, itemID int64) undo {
	var prevs []db.Todo
	for i, t := range s.todos {
		if t.TripID == tripID && t.ItemID.Valid && t.ItemID.Int64 == itemID {
			prevs = append(prevs, t)
			t.ItemID = pgtype.Int8{}
			s.todos[i] = t
		}
	}
	return func() {
		for _, p := range prevs {
			s.restoreTodoLocked(p)
		}
	}
}

// cascadeTripDeleteTodosLocked removes the trip's to-dos, assignees and ticks, as the trip FKs do.
func (s *fakeStore) cascadeTripDeleteTodosLocked(tripID int64) undo {
	var goneTodos []db.Todo
	kept := s.todos[:0:0]
	for _, t := range s.todos {
		if t.TripID == tripID {
			goneTodos = append(goneTodos, t)
		} else {
			kept = append(kept, t)
		}
	}
	s.todos = kept
	goneAss, goneTicks := s.removeTodoChildrenLocked(func(tid, _ int64) bool { return tid == tripID })
	undoReminderRows := s.cascadeTodoReminderRowsLocked(func(tid, _ int64) bool { return tid == tripID })
	return func() {
		undoReminderRows()
		s.todos = append(s.todos, goneTodos...)
		s.todoAssignees = append(s.todoAssignees, goneAss...)
		s.todoTicks = append(s.todoTicks, goneTicks...)
	}
}

// ---- test accessors and seeds --------------------------------------------------------------------------------------------

// todoRows returns a copy of the stored to-dos, ordered by id.
func (s *fakeStore) todoRows() []db.Todo {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]db.Todo{}, s.todos...)
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// todoAssigneeRows returns a copy of the stored assignee rows (members or not), ordered by to-do id then email.
func (s *fakeStore) todoAssigneeRows() []db.TodoAssignee {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]db.TodoAssignee{}, s.todoAssignees...)
	sort.Slice(out, func(i, j int) bool {
		if out[i].TodoID != out[j].TodoID {
			return out[i].TodoID < out[j].TodoID
		}
		return out[i].Email < out[j].Email
	})
	return out
}

// todoTickRows returns a copy of the stored tick rows, ordered by id.
func (s *fakeStore) todoTickRows() []db.TodoTick {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]db.TodoTick{}, s.todoTicks...)
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// seedTodo stores a to-do as given with the given assignee emails and returns its id. A zero ID gets the next one; a zero
// Version becomes 1; an empty Cadence becomes daily.
func (s *fakeStore) seedTodo(t db.Todo, assignees ...string) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if t.ID == 0 {
		s.nextTodoID++
		t.ID = s.nextTodoID
	} else if t.ID > s.nextTodoID {
		s.nextTodoID = t.ID
	}
	if t.Version == 0 {
		t.Version = 1
	}
	if t.Cadence == "" {
		t.Cadence = "daily"
	}
	if !t.CreatedAt.Valid {
		t.CreatedAt = now()
	}
	if !t.UpdatedAt.Valid {
		t.UpdatedAt = now()
	}
	s.todos = append(s.todos, t)
	for _, e := range assignees {
		s.todoAssignees = append(s.todoAssignees, db.TodoAssignee{TodoID: t.ID, TripID: t.TripID, Email: e})
	}
	return t.ID
}

// ---- transaction view: every write records its undo ---------------------------------------------------------------------

func (t *txStore) InsertTodo(_ context.Context, arg db.InsertTodoParams) (db.Todo, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	row, u, err := t.insertTodoLocked(arg)
	t.record(u)
	return row, err
}

func (t *txStore) UpdateTodoVersioned(_ context.Context, arg db.UpdateTodoVersionedParams) (db.Todo, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	row, u, err := t.updateTodoLocked(arg)
	t.record(u)
	return row, err
}

func (t *txStore) DeleteTodo(_ context.Context, arg db.DeleteTodoParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteTodoLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) UnlinkItemTodos(_ context.Context, arg db.UnlinkItemTodosParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.unlinkItemTodosLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) SetTodoDone(_ context.Context, arg db.SetTodoDoneParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.setTodoDoneLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) DeleteTodoAssignees(_ context.Context, arg db.DeleteTodoAssigneesParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteTodoAssigneesLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) InsertTodoAssignee(_ context.Context, arg db.InsertTodoAssigneeParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.insertTodoAssigneeLocked(arg)
	t.record(u)
	return err
}

func (t *txStore) DeleteMemberAssignees(_ context.Context, arg db.DeleteMemberAssigneesParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteMemberAssigneesLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) InsertTodoTick(_ context.Context, arg db.InsertTodoTickParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.insertTodoTickLocked(arg)
	t.record(u)
	return err
}
