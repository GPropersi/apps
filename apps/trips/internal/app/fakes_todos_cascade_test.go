package app

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// seedTodoTrip seeds a trip with one plan, one to-do tied to it with an assignee and one tick, and returns their ids.
func seedTodoTrip(t *testing.T, st *fakeStore) (tripID, itemID, todoID int64) {
	t.Helper()
	tripID = st.seedTrip(db.Trip{Name: "T", TimeZone: "UTC", Status: "active", Version: 1})
	st.seedTripMember(tripID, pOwner, "owner")
	itemID = st.seedItem(db.Item{TripID: tripID, Type: "food", Title: "Lunch", StartDate: dateOf("2027-01-02"), TimeZone: "UTC"})
	todoID = st.seedTodo(db.Todo{TripID: tripID, ItemID: pgInt8(itemID), Title: "Book", StartDate: dateOf("2027-01-01"), Version: 2}, pOwner)
	err := st.InsertTodoTick(context.Background(), db.InsertTodoTickParams{TripID: tripID, TodoID: todoID, Email: pOwner, OpID: "op1",
		WantDone: true, At: now(), Applied: true, Done: true})
	if err != nil {
		t.Fatal(err)
	}
	return tripID, itemID, todoID
}

func TestFakeTripDeleteRemovesTodosAssigneesAndTicksAndRollsBack(t *testing.T) {
	st := newFakeStore()
	tripID, _, _ := seedTodoTrip(t, st)
	otherTrip, _, _ := seedTodoTrip(t, st)
	before := snapshot(st)
	boom := errors.New("rollback")
	err := st.InTx(context.Background(), func(q db.Querier) error {
		if n, err := q.DeleteTrip(context.Background(), tripID); n != 1 || err != nil {
			t.Fatalf("delete trip = %d, %v", n, err)
		}
		return boom
	})
	if !errors.Is(err, boom) || snapshot(st) != before {
		t.Fatalf("a rolled-back trip delete changed the fake (err %v)", err)
	}
	if n, err := st.DeleteTrip(context.Background(), tripID); n != 1 || err != nil {
		t.Fatalf("delete trip = %d, %v", n, err)
	}
	for _, td := range st.todoRows() {
		if td.TripID == tripID {
			t.Fatal("the deleted trip's to-do remains")
		}
	}
	for _, a := range st.todoAssigneeRows() {
		if a.TripID == tripID {
			t.Fatal("the deleted trip's assignee remains")
		}
	}
	for _, k := range st.todoTickRows() {
		if k.TripID == tripID {
			t.Fatal("the deleted trip's tick remains")
		}
	}
	if len(st.todoRows()) != 1 || len(st.todoAssigneeRows()) != 1 || len(st.todoTickRows()) != 1 || st.todoRows()[0].TripID != otherTrip {
		t.Fatal("another trip's to-do rows were removed")
	}
}

func TestFakeItemDeleteKeepsTheTodoWithItemIDNull(t *testing.T) {
	st := newFakeStore()
	tripID, itemID, todoID := seedTodoTrip(t, st)
	before := snapshot(st)
	boom := errors.New("rollback")
	_ = st.InTx(context.Background(), func(q db.Querier) error {
		if n, err := q.DeleteItem(context.Background(), db.DeleteItemParams{ID: itemID, TripID: tripID}); n != 1 || err != nil {
			t.Fatalf("delete item = %d, %v", n, err)
		}
		return boom
	})
	if snapshot(st) != before {
		t.Fatal("a rolled-back item delete changed the to-do")
	}
	if n, err := st.DeleteItem(context.Background(), db.DeleteItemParams{ID: itemID, TripID: tripID}); n != 1 || err != nil {
		t.Fatalf("delete item = %d, %v", n, err)
	}
	got := st.todoRows()
	if len(got) != 1 || got[0].ID != todoID || got[0].TripID != tripID || got[0].ItemID.Valid || got[0].Version != 2 {
		t.Fatalf("to-do after the plan's delete = %+v, want it kept with item_id null and the version untouched", got)
	}
	if len(st.todoAssigneeRows()) != 1 || len(st.todoTickRows()) != 1 {
		t.Fatal("the to-do's assignees or ticks went with the plan")
	}
}

func TestFakeDeleteTodoTakesItsAssigneesAndTicks(t *testing.T) {
	st := newFakeStore()
	tripID, _, todoID := seedTodoTrip(t, st)
	before := snapshot(st)
	boom := errors.New("rollback")
	_ = st.InTx(context.Background(), func(q db.Querier) error {
		if n, err := q.DeleteTodo(context.Background(), db.DeleteTodoParams{ID: todoID, TripID: tripID}); n != 1 || err != nil {
			t.Fatalf("delete to-do = %d, %v", n, err)
		}
		return boom
	})
	if snapshot(st) != before {
		t.Fatal("a rolled-back to-do delete changed the fake")
	}
	if n, err := st.DeleteTodo(context.Background(), db.DeleteTodoParams{ID: todoID, TripID: tripID}); n != 1 || err != nil {
		t.Fatalf("delete to-do = %d, %v", n, err)
	}
	if len(st.todoRows()) != 0 || len(st.todoAssigneeRows()) != 0 || len(st.todoTickRows()) != 0 {
		t.Fatal("a deleted to-do left assignees or ticks behind")
	}
}

func TestFakeFailingTransactionLeavesAllThreeTodoTablesUnchanged(t *testing.T) {
	st := newFakeStore()
	tripID, itemID, todoID := seedTodoTrip(t, st)
	before := snapshot(st)
	boom := errors.New("rollback")
	ctx := context.Background()
	err := st.InTx(ctx, func(q db.Querier) error {
		created, err := q.InsertTodo(ctx, db.InsertTodoParams{TripID: tripID, Title: "New", StartDate: dateOf("2027-01-01"), Cadence: "weekly"})
		if err != nil {
			return err
		}
		if err := q.InsertTodoAssignee(ctx, db.InsertTodoAssigneeParams{TodoID: created.ID, TripID: tripID, Email: pOwner}); err != nil {
			return err
		}
		if _, err := q.UpdateTodoVersioned(ctx, db.UpdateTodoVersionedParams{ID: todoID, TripID: tripID, ExpectedVersion: 2, Title: "Renamed",
			StartDate: dateOf("2027-01-01"), Cadence: "daily"}); err != nil {
			return err
		}
		if _, err := q.SetTodoDone(ctx, db.SetTodoDoneParams{ID: todoID, TripID: tripID, Done: true, DoneBy: textOf(pOwner), DoneAt: now()}); err != nil {
			return err
		}
		if err := q.InsertTodoTick(ctx, db.InsertTodoTickParams{TripID: tripID, TodoID: todoID, Email: pOwner, OpID: "op2", At: now()}); err != nil {
			return err
		}
		if _, err := q.DeleteTodoAssignees(ctx, db.DeleteTodoAssigneesParams{TodoID: todoID, TripID: tripID}); err != nil {
			return err
		}
		if _, err := q.UnlinkItemTodos(ctx, db.UnlinkItemTodosParams{TripID: tripID, ItemID: pgInt8(itemID)}); err != nil {
			return err
		}
		if _, err := q.DeleteMemberAssignees(ctx, db.DeleteMemberAssigneesParams{TripID: tripID, Email: pOwner}); err != nil {
			return err
		}
		return boom
	})
	if !errors.Is(err, boom) || snapshot(st) != before {
		t.Fatalf("a failing transaction left its writes behind (err %v)", err)
	}
}

func TestFakeUnlinkBumpsVersionAndSetDoneDoesNot(t *testing.T) {
	st := newFakeStore()
	tripID, itemID, todoID := seedTodoTrip(t, st)
	ctx := context.Background()
	if n, err := st.SetTodoDone(ctx, db.SetTodoDoneParams{ID: todoID, TripID: tripID, Done: true, DoneBy: textOf(pOwner), DoneAt: now()}); n != 1 || err != nil {
		t.Fatalf("set done = %d, %v", n, err)
	}
	if got := st.todoRows()[0]; got.Version != 2 || !got.Done {
		t.Fatalf("after a tick: %+v, want done and version 2 untouched", got)
	}
	if n, err := st.UnlinkItemTodos(ctx, db.UnlinkItemTodosParams{TripID: tripID, ItemID: pgInt8(itemID)}); n != 1 || err != nil {
		t.Fatalf("unlink = %d, %v", n, err)
	}
	if got := st.todoRows()[0]; got.Version != 3 || got.ItemID.Valid {
		t.Fatalf("after unlink: %+v, want version 3 and no item", got)
	}
}

func TestFakeRefusesWhatTheTodoConstraintsRefuse(t *testing.T) {
	st := newFakeStore()
	tripID, _, todoID := seedTodoTrip(t, st)
	ctx := context.Background()
	day := dateOf("2027-01-01")
	before := dateOf("2026-12-31")
	isCheck := func(err error, name string) bool {
		var pg *pgconn.PgError
		return errors.As(err, &pg) && pg.Code == "23514" && pg.ConstraintName == name
	}
	isUnique := func(err error, name string) bool {
		var pg *pgconn.PgError
		return errors.As(err, &pg) && pg.Code == "23505" && pg.ConstraintName == name
	}
	long := make([]byte, 121)
	for i := range long {
		long[i] = 'x'
	}
	for _, c := range []struct {
		name  string
		arg   db.InsertTodoParams
		check string
	}{
		{"empty title", db.InsertTodoParams{TripID: tripID, StartDate: day, Cadence: "daily"}, "todos_title_check"},
		{"long title", db.InsertTodoParams{TripID: tripID, Title: string(long), StartDate: day, Cadence: "daily"}, "todos_title_check"},
		{"due before start", db.InsertTodoParams{TripID: tripID, Title: "t", StartDate: day, DueDate: before, Cadence: "daily"}, "todos_due_check"},
		{"unknown cadence", db.InsertTodoParams{TripID: tripID, Title: "t", StartDate: day, Cadence: "hourly"}, "todos_cadence_check"},
	} {
		if _, err := st.InsertTodo(ctx, c.arg); !isCheck(err, c.check) {
			t.Errorf("%s: err = %v, want the %s violation", c.name, err, c.check)
		}
	}
	if err := st.InsertTodoAssignee(ctx, db.InsertTodoAssigneeParams{TodoID: todoID, TripID: tripID, Email: "Mixed@Example.test"}); !isCheck(err, "todo_assignees_email_check") {
		t.Errorf("uppercase email: err = %v", err)
	}
	if err := st.InsertTodoAssignee(ctx, db.InsertTodoAssigneeParams{TodoID: todoID, TripID: tripID, Email: pOwner}); !isUnique(err, "todo_assignees_pkey") {
		t.Errorf("duplicate assignee: err = %v", err)
	}
	isFK := func(err error, name string) bool {
		var pg *pgconn.PgError
		return errors.As(err, &pg) && pg.Code == "23503" && pg.ConstraintName == name
	}
	if err := st.InsertTodoAssignee(ctx, db.InsertTodoAssigneeParams{TodoID: todoID, TripID: tripID + 99, Email: pEditor}); !isFK(err, "todo_assignees_todo_fkey") {
		t.Errorf("assignee for a to-do of another trip: err = %v", err)
	}
	if err := st.InsertTodoTick(ctx, db.InsertTodoTickParams{TripID: tripID, TodoID: todoID + 99, Email: pOwner, OpID: "fk", At: now()}); !isFK(err, "todo_ticks_todo_fkey") {
		t.Errorf("tick for a missing to-do: err = %v", err)
	}
	multibyte := strings.Repeat("é", 40) // 80 bytes, 40 characters: within the CHECK
	if err := st.InsertTodoTick(ctx, db.InsertTodoTickParams{TripID: tripID, TodoID: todoID, Email: pOwner, OpID: multibyte, At: now()}); err != nil {
		t.Errorf("a 40-character multibyte op id: err = %v", err)
	}
	dup := db.InsertTodoTickParams{TripID: tripID, TodoID: todoID, Email: pOwner, OpID: "op1", At: now()}
	if err := st.InsertTodoTick(ctx, dup); !isUnique(err, "todo_ticks_key") {
		t.Errorf("duplicate tick key: err = %v", err)
	}
	dup.Email = pEditor // another person's identical op id is not a duplicate
	if err := st.InsertTodoTick(ctx, dup); err != nil {
		t.Errorf("another person's tick with the same op id: err = %v", err)
	}
	dup.OpID = ""
	if err := st.InsertTodoTick(ctx, dup); !isCheck(err, "todo_ticks_op_id_check") {
		t.Errorf("empty op id: err = %v", err)
	}
	if _, err := st.SetTodoDone(ctx, db.SetTodoDoneParams{ID: todoID, TripID: tripID, Done: true, DoneBy: textOf(pOwner)}); !isCheck(err, "todos_done_pair_check") {
		t.Errorf("done_by without done_at: err = %v", err)
	}
	if _, err := st.UpdateTodoVersioned(ctx, db.UpdateTodoVersionedParams{ID: todoID, TripID: tripID, ExpectedVersion: 1, Title: "x", StartDate: day, Cadence: "daily"}); !errors.Is(err, pgx.ErrNoRows) {
		t.Errorf("a stale version: err = %v, want no rows", err)
	}
}

func TestFakeListTripMembersCarriesTheDisplayName(t *testing.T) {
	st := newFakeStore()
	tripID := st.seedTrip(db.Trip{Name: "T", TimeZone: "UTC", Status: "active", Version: 1})
	st.seedTripMember(tripID, pOwner, "owner")
	st.seedTripMember(tripID, pEditor, "editor")
	seedDisplayName(st, pEditor, "Ed")
	rows, err := st.ListTripMembers(context.Background(), tripID)
	if err != nil || len(rows) != 2 || rows[0].Name != "" || rows[1].Name != "Ed" {
		t.Fatalf("members = %+v, %v, want '' for a person without settings and the display name for the other", rows, err)
	}
}

func TestFakeListTodoAssigneesShowsCurrentMembersOnly(t *testing.T) {
	st := newFakeStore()
	tripID, _, todoID := seedTodoTrip(t, st)
	st.seedTodo(db.Todo{TripID: tripID, Title: "Other", StartDate: dateOf("2027-01-01")}, pOwner, pEditor) // pEditor is no member
	seedDisplayName(st, pOwner, "Own")
	rows, err := st.ListTodoAssignees(context.Background(), tripID)
	if err != nil || len(rows) != 2 || rows[0].TodoID != todoID || rows[0].Name != "Own" || rows[1].Email != pOwner {
		t.Fatalf("assignees = %+v, %v, want the owner on each to-do and nobody who is not a member", rows, err)
	}
	if n, err := st.DeleteMemberAssignees(context.Background(), db.DeleteMemberAssigneesParams{TripID: tripID, Email: pOwner}); err != nil || n < 1 {
		t.Errorf("DeleteMemberAssignees = %d, %v", n, err)
	}
}
