package app

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// These tests hold the fake to the rules test_image.sh proves on real Postgres, so service tests can trust it.

func pgErrIs(err error, code, constraint string) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && pg.Code == code && pg.ConstraintName == constraint
}

func isCheck(err error, name string) bool { return pgErrIs(err, "23514", name) }

func isFK(err error, name string) bool { return pgErrIs(err, "23503", name) }

func pgInt2(n int16) pgtype.Int2 { return pgtype.Int2{Int16: n, Valid: true} }

func TestFakeSnoozeAndReminderConstraints(t *testing.T) {
	st := newFakeStore()
	ctx := context.Background()
	tripID, _, todoID := seedTodoTrip(t, st)
	day := dateOf("2027-01-05")

	if err := st.UpsertOwnSnooze(ctx, db.UpsertOwnSnoozeParams{TodoID: todoID, TripID: tripID, Email: "Mixed@Example.test", Until: day}); !isCheck(err, "todo_snoozes_email_check") {
		t.Errorf("mixed-case snooze email = %v, want the email CHECK", err)
	}
	if err := st.UpsertOwnSnooze(ctx, db.UpsertOwnSnoozeParams{TodoID: todoID, TripID: tripID + 99, Email: pOwner, Until: day}); !isFK(err, "todo_snoozes_todo_fkey") {
		t.Errorf("snooze of a to-do in another trip = %v, want the foreign key", err)
	}
	// A second upsert replaces the date, never adds a row.
	for _, d := range []string{"2027-01-05", "2027-01-09"} {
		if err := st.UpsertOwnSnooze(ctx, db.UpsertOwnSnoozeParams{TodoID: todoID, TripID: tripID, Email: pOwner, Until: dateOf(d)}); err != nil {
			t.Fatalf("upsert %s = %v", d, err)
		}
	}
	if rows := st.snoozeRows(); len(rows) != 1 || rows[0].Until != dateOf("2027-01-09") {
		t.Errorf("snoozes = %v, want the one row at 2027-01-09", rows)
	}
	if got, err := st.ListOwnSnoozes(ctx, db.ListOwnSnoozesParams{TripID: tripID, Email: pEditor}); err != nil || len(got) != 0 {
		t.Errorf("another person's snoozes = %v, %v, want none", got, err)
	}

	ins := db.InsertTodoReminderIfMemberParams{TodoID: todoID, TripID: tripID, Email: pOwner, LocalDate: day, Outcome: "sent", At: now()}
	if n, err := st.InsertTodoReminderIfMember(ctx, ins); n != 1 || err != nil {
		t.Fatalf("first reminder insert = %d, %v", n, err)
	}
	if n, err := st.InsertTodoReminderIfMember(ctx, ins); n != 0 || err != nil {
		t.Errorf("second reminder insert for the same day = %d, %v, want 0 rows", n, err)
	}
	ins.LocalDate = dateOf("2027-01-06")
	ins.Email = pEditor // not a member of the trip
	if n, err := st.InsertTodoReminderIfMember(ctx, ins); n != 0 || err != nil {
		t.Errorf("reminder insert for a non-member = %d, %v, want 0 rows", n, err)
	}
	ins.Email, ins.Outcome = pOwner, "maybe"
	if _, err := st.InsertTodoReminderIfMember(ctx, ins); !isCheck(err, "todo_reminders_outcome_check") {
		t.Errorf("unknown outcome = %v, want the outcome CHECK", err)
	}
	if rows := st.reminderRows(); len(rows) != 1 {
		t.Errorf("reminders = %v, want only the first", rows)
	}
}

func TestFakeDeletingATodoOrTripTakesSnoozesAndRemindersAndRollsBack(t *testing.T) {
	st := newFakeStore()
	ctx := context.Background()
	tripID, _, todoID := seedTodoTrip(t, st)
	otherTrip, _, otherTodo := seedTodoTrip(t, st)
	day := dateOf("2027-01-05")
	for _, p := range []struct{ trip, todo int64 }{{tripID, todoID}, {otherTrip, otherTodo}} {
		st.seedSnooze(db.TodoSnooze{TodoID: p.todo, TripID: p.trip, Email: pOwner, Until: day})
		st.seedReminder(db.TodoReminder{TodoID: p.todo, TripID: p.trip, Email: pOwner, LocalDate: day})
	}

	// A rolled-back delete of the to-do puts both rows back.
	err := st.InTx(ctx, func(q db.Querier) error {
		if n, err := q.DeleteTodo(ctx, db.DeleteTodoParams{ID: todoID, TripID: tripID}); n != 1 || err != nil {
			t.Fatalf("delete = %d, %v", n, err)
		}
		return errors.New("rollback")
	})
	if err == nil || len(st.snoozeRows()) != 2 || len(st.reminderRows()) != 2 {
		t.Fatalf("after a rolled-back delete: err %v, snoozes %v, reminders %v", err, st.snoozeRows(), st.reminderRows())
	}

	if n, err := st.DeleteTodo(ctx, db.DeleteTodoParams{ID: todoID, TripID: tripID}); n != 1 || err != nil {
		t.Fatalf("delete = %d, %v", n, err)
	}
	if s, r := st.snoozeRows(), st.reminderRows(); len(s) != 1 || s[0].TripID != otherTrip || len(r) != 1 || r[0].TripID != otherTrip {
		t.Errorf("after deleting the to-do: snoozes %v, reminders %v, want only the other trip's", s, r)
	}
	if n, err := st.DeleteTrip(ctx, otherTrip); n != 1 || err != nil {
		t.Fatalf("delete trip = %d, %v", n, err)
	}
	if len(st.snoozeRows()) != 0 || len(st.reminderRows()) != 0 {
		t.Errorf("after deleting the trip: snoozes %v, reminders %v, want none", st.snoozeRows(), st.reminderRows())
	}
}

func TestFakeCountRejectsWhatTheCheckRejects(t *testing.T) {
	st := newFakeStore()
	tripID, _, todoID := seedTodoTrip(t, st)
	for _, n := range []int16{1, 7, 0, -1} {
		arg := db.InsertTodoParams{TripID: tripID, Title: "t", StartDate: dateOf("2027-01-01"), Cadence: "every_few_days", CadenceDays: pgInt2(n)}
		if _, err := st.InsertTodo(context.Background(), arg); !isCheck(err, "todos_cadence_days_check") {
			t.Errorf("insert with count %d = %v, want the count CHECK", n, err)
		}
	}
	upd := db.UpdateTodoVersionedParams{ID: todoID, TripID: tripID, ExpectedVersion: 2, Title: "t", StartDate: dateOf("2027-01-01"), Cadence: "every_few_days", CadenceDays: pgInt2(9)}
	if _, err := st.UpdateTodoVersioned(context.Background(), upd); !isCheck(err, "todos_cadence_days_check") {
		t.Errorf("update with count 9 = %v, want the count CHECK", err)
	}
}

func TestFakeCompareAndSetDestinationWrites(t *testing.T) {
	st := newFakeStore()
	ctx := context.Background()
	d := st.insertDestForTest(pOwner, 77)
	if n, _ := st.SetDestinationStaleIfNotifs(ctx, db.SetDestinationStaleIfNotifsParams{Stale: true, DestinationID: d, Email: pOwner, NotifsID: 78}); n != 0 {
		t.Errorf("stale with another notifs id changed %d rows, want 0", n)
	}
	if n, _ := st.SetDestinationStaleIfNotifs(ctx, db.SetDestinationStaleIfNotifsParams{Stale: true, DestinationID: d, Email: pOwner, NotifsID: 77}); n != 1 {
		t.Errorf("stale with the matching notifs id changed %d rows, want 1", n)
	}
	if n, _ := st.DeleteDestinationIfNotifs(ctx, db.DeleteDestinationIfNotifsParams{DestinationID: d, Email: pOwner, NotifsID: 78}); n != 0 {
		t.Errorf("delete with another notifs id removed %d rows, want 0", n)
	}
	if n, _ := st.DeleteDestinationIfNotifs(ctx, db.DeleteDestinationIfNotifsParams{DestinationID: d, Email: pOwner, NotifsID: 77}); n != 1 {
		t.Errorf("delete with the matching notifs id removed %d rows, want 1", n)
	}
}

func TestFakeReminderCandidates(t *testing.T) {
	st := newFakeStore()
	ctx := context.Background()
	active := seedFull(st, "active", 1)
	draft := seedFull(st, "draft", 1)
	start := dateOf("2027-03-01")
	open := st.seedTodo(db.Todo{TripID: active, Title: "Open", StartDate: start}, pOwner, pViewer, "gone@x.y") // gone@x.y is no member
	st.seedTodo(db.Todo{TripID: active, Title: "Done", StartDate: start, Done: true}, pOwner)
	st.seedTodo(db.Todo{TripID: draft, Title: "Draft", StartDate: start}, pOwner, pEditor)
	st.seedSnooze(db.TodoSnooze{TodoID: open, TripID: active, Email: pViewer, Until: dateOf("2027-03-09")})
	st.seedReminder(db.TodoReminder{TodoID: open, TripID: active, Email: pViewer, LocalDate: dateOf("2027-03-02")})
	st.seedReminder(db.TodoReminder{TodoID: open, TripID: active, Email: pViewer, LocalDate: dateOf("2027-03-04")})
	st.insertDestForTest(pViewer, 5)

	rows, err := st.ListReminderCandidates(ctx)
	if err != nil {
		t.Fatalf("ListReminderCandidates = %v", err)
	}
	var got []string
	for _, r := range rows {
		got = append(got, r.Title+":"+r.Email)
	}
	// The open to-do's two members and the draft trip's owner; not the done to-do, the non-member or the draft's editor.
	if len(got) != 3 {
		t.Fatalf("candidates = %v, want Open:owner, Open:viewer and Draft:owner", got)
	}
	for _, r := range rows {
		switch {
		case r.Title == "Open" && r.Email == pViewer:
			if r.SnoozeUntil != dateOf("2027-03-09") || r.LastReminded != dateOf("2027-03-04") || !r.HasDestination || r.HasNtfy {
				t.Errorf("viewer row = %+v", r)
			}
			if r.TimeZone != "America/Los_Angeles" || r.SendHour != 7 {
				t.Errorf("a person with no settings row must get the defaults, got %q / %d", r.TimeZone, r.SendHour)
			}
		case r.Title == "Open" && r.Email == pOwner:
			if r.SnoozeUntil.Valid || r.LastReminded.Valid || r.HasDestination || r.HasNtfy {
				t.Errorf("owner row = %+v", r)
			}
		}
	}
	if _, err := st.GetReminderFacts(ctx, db.GetReminderFactsParams{TodoID: open, Email: "gone@x.y"}); !errors.Is(err, pgx.ErrNoRows) {
		t.Errorf("facts of a non-member = %v, want no rows", err)
	}
	if r, err := st.GetReminderFacts(ctx, db.GetReminderFactsParams{TodoID: open, Email: pViewer}); err != nil || r.TodoID != open {
		t.Errorf("facts of the viewer = %+v, %v", r, err)
	}
}
