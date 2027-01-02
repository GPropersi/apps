package app

import (
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// createTodo posts a to-do as the owner and returns the decoded answer; it fails the test unless the answer is 201.
func createTodo(t *testing.T, hn *harness, trip int64, extra ...any) todoOut {
	t.Helper()
	rec := hn.as(pOwner, req{method: "POST", path: todosURL(trip), body: body(todoBase(), extra...)})
	var got todoResp
	decode(t, rec.Body.String(), &got)
	if rec.Code != 201 {
		t.Fatalf("create %v = %d %q", extra, rec.Code, rec.Body.String())
	}
	return got.Todo
}

func TestTodoCreateCadenceDays(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)

	cases := []struct {
		name     string
		extra    []any
		cadence  string
		wantDays int16 // 0 = absent from the answer
		stored   bool  // the stored count is not NULL
	}{
		{"default is daily with no count", nil, "daily", 0, false},
		{"weekly has no count", []any{"cadence", "weekly"}, "weekly", 0, false},
		{"every few days defaults to 3 and stores 3", []any{"cadence", "every_few_days"}, "every_few_days", 3, true},
		{"every few days with a count", []any{"cadence", "every_few_days", "cadence_days", 5}, "every_few_days", 5, true},
		{"lowest count", []any{"cadence", "every_few_days", "cadence_days", 2}, "every_few_days", 2, true},
		{"highest count", []any{"cadence", "every_few_days", "cadence_days", 6}, "every_few_days", 6, true},
		{"a null count is no count", []any{"cadence", "every_few_days", "cadence_days", nil}, "every_few_days", 3, true},
		{"a null count with another cadence", []any{"cadence", "daily", "cadence_days", nil}, "daily", 0, false},
	}
	for _, c := range cases {
		got := createTodo(t, hn, trip, c.extra...)
		if got.Cadence != c.cadence {
			t.Errorf("%s: cadence = %q, want %q", c.name, got.Cadence, c.cadence)
		}
		switch {
		case c.wantDays == 0 && got.CadenceDays != nil:
			t.Errorf("%s: cadence_days = %d, want absent", c.name, *got.CadenceDays)
		case c.wantDays != 0 && (got.CadenceDays == nil || *got.CadenceDays != c.wantDays):
			t.Errorf("%s: cadence_days = %v, want %d", c.name, got.CadenceDays, c.wantDays)
		}
		if row := hn.store.todoRows()[len(hn.store.todoRows())-1]; row.CadenceDays.Valid != c.stored {
			t.Errorf("%s: stored count valid = %v, want %v", c.name, row.CadenceDays.Valid, c.stored)
		}
	}
}

func TestTodoCadenceDaysRefusals(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)
	before := snapshot(hn.store)
	every := []any{"cadence", "every_few_days"}
	with := func(extra ...any) string { return body(todoBase(), append(append([]any{}, every...), extra...)...) }
	for _, c := range []struct{ name, body, code string }{
		{"one", with("cadence_days", 1), "invalid_cadence_days"},
		{"seven", with("cadence_days", 7), "invalid_cadence_days"},
		{"zero", with("cadence_days", 0), "invalid_cadence_days"},
		{"negative", with("cadence_days", -3), "invalid_cadence_days"},
		{"fraction", with("cadence_days", 2.5), "invalid_cadence_days"},
		{"a string", with("cadence_days", "3"), "invalid_cadence_days"},
		{"a bool", with("cadence_days", true), "invalid_cadence_days"},
		{"out of int16 range", with("cadence_days", 70000), "invalid_cadence_days"},
		{"with daily", body(todoBase(), "cadence", "daily", "cadence_days", 3), "invalid_cadence_days"},
		{"with weekly", body(todoBase(), "cadence", "weekly", "cadence_days", 3), "invalid_cadence_days"},
		{"with no cadence in the request", body(todoBase(), "cadence_days", 3), "invalid_cadence_days"},
		{"with a null cadence", body(todoBase(), "cadence", nil, "cadence_days", 3), "invalid_cadence_days"},
		// Precedence: an invalid cadence is reported before the count, and the count before the assignees.
		{"invalid cadence first", body(todoBase(), "cadence", "hourly", "cadence_days", 9), "invalid_cadence"},
		{"count before assignees", body(todoBase(), "cadence_days", 3, "assignees", "x"), "invalid_cadence_days"},
		{"title before count", body(todoBase(), "title", " ", "cadence_days", 3), "invalid_title"},
	} {
		wantCode(t, c.name, hn.as(pOwner, req{method: "POST", path: todosURL(trip), body: c.body}), 400, c.code)
	}
	if snapshot(hn.store) != before {
		t.Fatal("a refused create wrote something")
	}
}

func TestTodoUpdateCadenceDays(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)
	id := hn.store.seedTodo(db.Todo{TripID: trip, Title: "Book", StartDate: dateOf("2027-03-01"), Cadence: "every_few_days",
		CadenceDays: pgtype.Int2{Int16: 4, Valid: true}}, pOwner)
	version := 1
	put := func(extra ...any) (int, todoOut) {
		t.Helper()
		rec := hn.as(pOwner, req{method: "PUT", path: todoURL(trip, id), body: body(todoBase(), append([]any{"version", version, "assignees", []string{pOwner}}, extra...)...)})
		var got todoResp
		decode(t, rec.Body.String(), &got)
		if rec.Code == 200 {
			version++
		}
		return rec.Code, got.Todo
	}
	want := func(step string, code int, got todoOut, cadence string, days int16, stored pgtype.Int2) {
		t.Helper()
		if code != 200 || got.Cadence != cadence {
			t.Fatalf("%s: %d cadence %q, want 200 %q", step, code, got.Cadence, cadence)
		}
		if (days == 0) != (got.CadenceDays == nil) || (days != 0 && *got.CadenceDays != days) {
			t.Fatalf("%s: cadence_days = %v, want %d (0 = absent)", step, got.CadenceDays, days)
		}
		if row := hn.store.todoRows()[0]; row.CadenceDays != stored {
			t.Fatalf("%s: stored count = %+v, want %+v", step, row.CadenceDays, stored)
		}
	}

	// Omitting both keeps both.
	code, got := put()
	want("omit both", code, got, "every_few_days", 4, pgtype.Int2{Int16: 4, Valid: true})
	// The cadence alone keeps the stored count.
	code, got = put("cadence", "every_few_days")
	want("cadence only", code, got, "every_few_days", 4, pgtype.Int2{Int16: 4, Valid: true})
	// A new count replaces it.
	code, got = put("cadence", "every_few_days", "cadence_days", 6)
	want("new count", code, got, "every_few_days", 6, pgtype.Int2{Int16: 6, Valid: true})
	// Another cadence clears the count.
	code, got = put("cadence", "weekly")
	want("to weekly", code, got, "weekly", 0, pgtype.Int2{})
	// Back to every few days with none stored gives 3.
	code, got = put("cadence", "every_few_days")
	want("back to every few days", code, got, "every_few_days", 3, pgtype.Int2{Int16: 3, Valid: true})
	// A count alone (no cadence in the request) is refused and changes nothing, even though the stored cadence fits.
	before := snapshot(hn.store)
	rec := hn.as(pOwner, req{method: "PUT", path: todoURL(trip, id), body: body(todoBase(), "version", version, "assignees", []string{pOwner}, "cadence_days", 5)})
	wantCode(t, "count alone", rec, 400, "invalid_cadence_days")
	rec = hn.as(pOwner, req{method: "PUT", path: todoURL(trip, id), body: body(todoBase(), "version", version, "assignees", []string{pOwner}, "cadence", "daily", "cadence_days", 5)})
	wantCode(t, "count with daily", rec, 400, "invalid_cadence_days")
	if snapshot(hn.store) != before {
		t.Fatal("a refused update wrote something")
	}
}

// A NULL stored count with every_few_days (an older image wrote the cadence alone) reads as 3 and is kept as 3 by an edit.
func TestTodoNullCountReadsAsThree(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)
	id := hn.store.seedTodo(db.Todo{TripID: trip, Title: "Book", StartDate: dateOf("2027-03-01"), Cadence: "every_few_days"}, pOwner)
	rec := hn.as(pOwner, req{method: "GET", path: tripURL(trip) + "/view"})
	if rec.Code != 200 || !containsAll(rec.Body.String(), `"cadence":"every_few_days"`, `"cadence_days":3`) {
		t.Fatalf("view = %d %q", rec.Code, rec.Body.String())
	}
	rec = hn.as(pOwner, req{method: "PUT", path: todoURL(trip, id), body: body(todoBase(), "version", 1, "assignees", []string{pOwner})})
	if rec.Code != 200 || !containsAll(rec.Body.String(), `"cadence_days":3`) {
		t.Fatalf("update = %d %q", rec.Code, rec.Body.String())
	}
	if row := hn.store.todoRows()[0]; row.CadenceDays.Valid {
		t.Fatalf("an edit that omits the cadence must keep the NULL count, got %+v", row.CadenceDays)
	}
}

func containsAll(s string, parts ...string) bool {
	for _, p := range parts {
		if !strings.Contains(s, p) {
			return false
		}
	}
	return true
}

// An edit removes the snoozes of people it unassigns and keeps the others'.
func TestTodoUpdateClearsSnoozesOfUnassignedPeople(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)
	id := hn.store.seedTodo(db.Todo{TripID: trip, Title: "Book", StartDate: dateOf("2027-03-01")}, pOwner, pEditor)
	hn.store.seedSnooze(db.TodoSnooze{TodoID: id, TripID: trip, Email: pOwner, Until: dateOf("2027-03-05")})
	hn.store.seedSnooze(db.TodoSnooze{TodoID: id, TripID: trip, Email: pEditor, Until: dateOf("2027-03-06")})

	rec := hn.as(pOwner, req{method: "PUT", path: todoURL(trip, id), body: body(todoBase(), "version", 1, "assignees", []string{pOwner})})
	if rec.Code != 200 {
		t.Fatalf("update = %d %q", rec.Code, rec.Body.String())
	}
	rows := hn.store.snoozeRows()
	if len(rows) != 1 || rows[0].Email != pOwner {
		t.Fatalf("snoozes after unassigning the editor = %v, want only the owner's", rows)
	}
}
