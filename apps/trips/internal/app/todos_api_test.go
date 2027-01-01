package app

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

const (
	todoGoodBody = `{"title":"Buy train tickets","start_date":"2027-03-01"}`
	todoPutBody  = `{"title":"Buy train tickets","start_date":"2027-03-01","assignees":["owner@x.y"],"version":1}`
)

type todoResp struct {
	Todo todoOut `json:"todo"`
}

type todoConflictResp struct {
	Error   string  `json:"error"`
	Current todoOut `json:"current"`
}

func todosURL(tripID int64) string { return tripURL(tripID) + "/todos" }

func todoURL(tripID, todoID int64) string { return fmt.Sprintf("%s/%d", todosURL(tripID), todoID) }

func todoBase() map[string]any {
	return map[string]any{"title": "Buy train tickets", "start_date": "2027-03-01"}
}

// seedTodoTripFull is a ten-day trip with the five personas and one plan.
func seedTodoTripFull(hn *harness) (tripID, itemID int64) {
	tripID = seedLong(hn.store)
	itemID = seedFood(hn.store, tripID, "Dinner", "2027-03-05", 1)
	return tripID, itemID
}

func TestTodoWritesAreRefusedForAViewerAndHiddenFromAStranger(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)
	id := hn.store.seedTodo(db.Todo{TripID: trip, Title: "Book", StartDate: dateOf("2027-03-01")}, pOwner)
	draft := seedTripDates(hn.store, "draft", "2027-03-01", "2027-03-10", "UTC")
	before := snapshot(hn.store)
	for _, c := range []struct{ method, path, body string }{
		{"POST", todosURL(trip), todoGoodBody}, {"PUT", todoURL(trip, id), todoPutBody}, {"DELETE", todoURL(trip, id), `{"version":1}`},
	} {
		wantCode(t, "viewer "+c.method, hn.as(pViewer, req{method: c.method, path: c.path, body: c.body}), 403, "role_denied")
		wantCode(t, "stranger "+c.method, hn.as(pStranger, req{method: c.method, path: c.path, body: c.body}), 404, "trip_not_found")
	}
	wantCode(t, "draft editor", hn.as(pEditor, req{method: "POST", path: todosURL(draft), body: todoGoodBody}), 404, "trip_not_found")
	if snapshot(hn.store) != before {
		t.Fatal("a refused write changed something")
	}
}

func TestTodoCreateAssigneeRules(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)

	rec := hn.as(pEditor, req{method: "POST", path: todosURL(trip), body: todoGoodBody})
	var got todoResp
	decode(t, rec.Body.String(), &got)
	if rec.Code != 201 || got.Todo.Version != 1 || got.Todo.Cadence != "daily" || len(got.Todo.Assignees) != 1 ||
		got.Todo.Assignees[0].Email != pEditor || !got.Todo.Assignees[0].Mine || got.Todo.Assignees[0].Name != "editor" ||
		got.Todo.EndDate != "2027-03-10" || got.Todo.Done || got.Todo.DoneBy != nil || got.Todo.DoneAt != nil {
		t.Fatalf("create = %d %q", rec.Code, rec.Body.String())
	}

	rec = hn.as(pOwner, req{method: "POST", path: todosURL(trip), body: body(todoBase(), "assignees", []string{})})
	decode(t, rec.Body.String(), &got)
	if rec.Code != 201 || got.Todo.Assignees == nil || len(got.Todo.Assignees) != 0 {
		t.Fatalf("create with [] = %d %q", rec.Code, rec.Body.String())
	}
	if n := len(hn.store.todoAssigneeRows()); n != 1 {
		t.Fatalf("assignee rows = %d, want 1 (only the first to-do's)", n)
	}

	// Stored and compared lowercase; the answer lists them by name.
	rec = hn.as(pOwner, req{method: "POST", path: todosURL(trip), body: body(todoBase(), "assignees", []string{"  VIEWER@x.y ", pOwner})})
	decode(t, rec.Body.String(), &got)
	if rec.Code != 201 || len(got.Todo.Assignees) != 2 || got.Todo.Assignees[0].Email != pOwner || got.Todo.Assignees[1].Email != pViewer {
		t.Fatalf("create with two = %d %q", rec.Code, rec.Body.String())
	}

	before := snapshot(hn.store)
	rec = hn.as(pOwner, req{method: "POST", path: todosURL(trip), body: body(todoBase(), "assignees", []string{pOwner, "gone@x.y", pStranger})})
	var nm struct {
		Error  string   `json:"error"`
		Emails []string `json:"emails"`
	}
	decode(t, rec.Body.String(), &nm)
	if rec.Code != 409 || nm.Error != "not_member" || strings.Join(nm.Emails, ",") != "gone@x.y,"+pStranger {
		t.Fatalf("not member = %d %q", rec.Code, rec.Body.String())
	}
	if snapshot(hn.store) != before {
		t.Fatal("a refused create wrote something")
	}
}

func TestTodoPlanLink(t *testing.T) {
	hn := newHarness(t)
	trip, item := seedTodoTripFull(hn)
	other, otherItem := seedTodoTripFull(hn)
	_ = other

	rec := hn.as(pOwner, req{method: "POST", path: todosURL(trip), body: body(todoBase(), "item_id", item, "due_date", "2027-03-08")})
	var got todoResp
	decode(t, rec.Body.String(), &got)
	if rec.Code != 201 || got.Todo.ItemID == nil || *got.Todo.ItemID != item || got.Todo.EndDate != "2027-03-05" {
		t.Fatalf("linked create = %d %q", rec.Code, rec.Body.String())
	}
	before := snapshot(hn.store)
	for name, id := range map[string]int64{"another trip": otherItem, "missing": 987654} {
		wantCode(t, name, hn.as(pOwner, req{method: "POST", path: todosURL(trip), body: body(todoBase(), "item_id", id)}), 409, "anchor_gone")
	}
	wantCode(t, "item 0", hn.as(pOwner, req{method: "POST", path: todosURL(trip), body: body(todoBase(), "item_id", 0)}), 400, "invalid_body")
	if snapshot(hn.store) != before {
		t.Fatal("a refused create wrote something")
	}
}

func TestTodoCreateValidation(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)
	before := snapshot(hn.store)
	for _, c := range []struct{ name, body, code string }{
		{"spaces title", body(todoBase(), "title", "   "), "invalid_title"},
		{"missing title", body(todoBase(), "title", del), "invalid_title"},
		{"long title", body(todoBase(), "title", strings.Repeat("a", 121)), "invalid_title"},
		{"nul title", body(todoBase(), "title", "a\u0000b"), "invalid_title"},
		{"missing start", body(todoBase(), "start_date", del), "invalid_date"},
		{"malformed start", body(todoBase(), "start_date", "2027-3-1"), "invalid_date"},
		{"malformed due", body(todoBase(), "due_date", "soon"), "invalid_date"},
		{"due not a string", body(todoBase(), "due_date", 5), "invalid_date"},
		{"due before start", body(todoBase(), "due_date", "2027-02-28"), "due_before_start"},
		{"unknown cadence", body(todoBase(), "cadence", "hourly"), "invalid_cadence"},
		{"cadence not a string", body(todoBase(), "cadence", 3), "invalid_cadence"},
		{"assignees not a list", body(todoBase(), "assignees", "owner@x.y"), "invalid_assignees"},
		{"assignees not strings", body(todoBase(), "assignees", []int{1}), "invalid_assignees"},
		{"assignee blank", body(todoBase(), "assignees", []string{" "}), "invalid_assignees"},
		{"assignees repeat after lowercase", body(todoBase(), "assignees", []string{pOwner, "OWNER@x.y"}), "invalid_assignees"},
		{"too many assignees", body(todoBase(), "assignees", manyEmails(maxTripMembers+1)), "invalid_assignees"},
	} {
		wantCode(t, c.name, hn.as(pOwner, req{method: "POST", path: todosURL(trip), body: c.body}), 400, c.code)
	}
	wantCode(t, "not an object", hn.as(pOwner, req{method: "POST", path: todosURL(trip), body: `[]`}), 400, "invalid_body")
	if snapshot(hn.store) != before {
		t.Fatal("a refused create wrote something")
	}
	// Dates may lie outside the trip, and a due date may equal the start date.
	rec := hn.as(pOwner, req{method: "POST", path: todosURL(trip), body: body(todoBase(), "start_date", "2027-01-01", "due_date", "2027-01-01")})
	wantCode(t, "outside the trip", rec, 201, "-")
	// Thirty addresses are fine when they are all members; here the extra ones are not, so it is not_member, not invalid.
	wantCode(t, "thirty strangers", hn.as(pOwner, req{method: "POST", path: todosURL(trip), body: body(todoBase(), "assignees", manyEmails(maxTripMembers))}), 409, "not_member")
}

func manyEmails(n int) []string {
	out := make([]string, 0, n)
	for i := 0; i < n; i++ {
		out = append(out, fmt.Sprintf("p%d@x.y", i))
	}
	return out
}

func TestTodoCap(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)
	for i := 0; i < maxTodosPerTrip; i++ {
		hn.store.seedTodo(db.Todo{TripID: trip, Title: "t", StartDate: dateOf("2027-03-01")})
	}
	before := snapshot(hn.store)
	wantCode(t, "501st", hn.as(pOwner, req{method: "POST", path: todosURL(trip), body: todoGoodBody}), 409, "too_many_todos")
	if snapshot(hn.store) != before {
		t.Fatal("the refused create wrote something")
	}
}

func TestTodoUpdate(t *testing.T) {
	hn := newHarness(t)
	trip, item := seedTodoTripFull(hn)
	id := hn.store.seedTodo(db.Todo{TripID: trip, Title: "Book", StartDate: dateOf("2027-03-01"), Cadence: "weekly"}, pOwner)

	// Absent cadence keeps the stored one; the edit replaces the assignees and bumps the version by one.
	rec := hn.as(pEditor, req{method: "PUT", path: todoURL(trip, id), body: body(todoBase(), "version", 1, "assignees", []string{" VIEWER@x.y", pEditor}, "item_id", item)})
	var got todoResp
	decode(t, rec.Body.String(), &got)
	if rec.Code != 200 || got.Todo.Version != 2 || got.Todo.Cadence != "weekly" || got.Todo.Title != "Buy train tickets" ||
		len(got.Todo.Assignees) != 2 || got.Todo.Assignees[0].Email != pEditor || got.Todo.Assignees[1].Email != pViewer ||
		got.Todo.ItemID == nil || got.Todo.EndDate != "2027-03-05" {
		t.Fatalf("update = %d %q", rec.Code, rec.Body.String())
	}
	if rows := hn.store.todoAssigneeRows(); len(rows) != 2 {
		t.Fatalf("assignee rows = %v, want the two new ones", rows)
	}
	rec = hn.as(pOwner, req{method: "PUT", path: todoURL(trip, id), body: body(todoBase(), "version", 2, "assignees", []string{}, "cadence", "daily")})
	decode(t, rec.Body.String(), &got)
	if rec.Code != 200 || got.Todo.Version != 3 || got.Todo.Cadence != "daily" || len(got.Todo.Assignees) != 0 || got.Todo.ItemID != nil {
		t.Fatalf("second update = %d %q", rec.Code, rec.Body.String())
	}
	if rows := hn.store.todoAssigneeRows(); len(rows) != 0 {
		t.Fatalf("assignee rows after an edit to [] = %v, want none", rows)
	}
}

func TestTodoUpdateRefusals(t *testing.T) {
	hn := newHarness(t)
	trip, item := seedTodoTripFull(hn)
	_, otherItem := seedTodoTripFull(hn)
	id := hn.store.seedTodo(db.Todo{TripID: trip, Title: "Book", StartDate: dateOf("2027-03-01"), Version: 3}, pOwner)
	put := func(over ...any) string {
		return body(todoBase(), append([]any{"version", 3, "assignees", []string{pOwner}}, over...)...)
	}
	before := snapshot(hn.store)

	rec := hn.as(pOwner, req{method: "PUT", path: todoURL(trip, id), body: put("version", 2)})
	var c todoConflictResp
	decode(t, rec.Body.String(), &c)
	if rec.Code != 409 || c.Error != "version_conflict" || c.Current.ID != id || c.Current.Version != 3 || c.Current.Title != "Book" ||
		len(c.Current.Assignees) != 1 {
		t.Fatalf("stale = %d %q", rec.Code, rec.Body.String())
	}
	for _, c := range []struct {
		name, path, body string
		status           int
		code             string
	}{
		{"gone", todoURL(trip, id+99), put(), 410, "item_gone"},
		{"non-canonical id", todosURL(trip) + "/0" + fmt.Sprint(id), put(), 410, "item_gone"},
		{"anchor of another trip", todoURL(trip, id), put("item_id", otherItem), 409, "anchor_gone"},
		{"anchor gone", todoURL(trip, id), put("item_id", item+999), 409, "anchor_gone"},
		{"not a member", todoURL(trip, id), put("assignees", []string{pOwner, pStranger}), 409, "not_member"},
		{"no assignees key", todoURL(trip, id), body(todoBase(), "version", 3), 400, "invalid_assignees"},
		{"null assignees", todoURL(trip, id), put("assignees", nil), 400, "invalid_assignees"},
		{"no version", todoURL(trip, id), put("version", del), 400, "invalid_version"},
		{"version zero", todoURL(trip, id), put("version", 0), 400, "invalid_version"},
		{"version string", todoURL(trip, id), put("version", "3"), 400, "invalid_version"},
		{"malformed date", todoURL(trip, id), put("start_date", "x"), 400, "invalid_date"},
		{"due before start", todoURL(trip, id), put("due_date", "2027-02-01"), 400, "due_before_start"},
		{"spaces title", todoURL(trip, id), put("title", " "), 400, "invalid_title"},
		{"bad cadence", todoURL(trip, id), put("cadence", "x"), 400, "invalid_cadence"},
	} {
		wantCode(t, c.name, hn.as(pOwner, req{method: "PUT", path: c.path, body: c.body}), c.status, c.code)
	}
	if snapshot(hn.store) != before {
		t.Fatal("a refused edit changed something")
	}
}

func TestTodoDelete(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)
	id := hn.store.seedTodo(db.Todo{TripID: trip, Title: "Book", StartDate: dateOf("2027-03-01"), Version: 2}, pOwner, pEditor)
	if err := hn.store.InsertTodoTick(context.Background(), db.InsertTodoTickParams{TripID: trip, TodoID: id, Email: pOwner, OpID: "op1", WantDone: true, At: now(), Applied: true, Done: true}); err != nil {
		t.Fatal(err)
	}
	if len(hn.store.todoTickRows()) != 1 {
		t.Fatal("the seeded tick is missing before the delete")
	}
	keep := hn.store.seedTodo(db.Todo{TripID: trip, Title: "Keep", StartDate: dateOf("2027-03-01")}, pOwner)

	before := snapshot(hn.store)
	rec := hn.as(pOwner, req{method: "DELETE", path: todoURL(trip, id), body: `{"version":1}`})
	var c todoConflictResp
	decode(t, rec.Body.String(), &c)
	if rec.Code != 409 || c.Error != "version_conflict" || c.Current.Version != 2 || len(c.Current.Assignees) != 2 {
		t.Fatalf("stale delete = %d %q", rec.Code, rec.Body.String())
	}
	wantCode(t, "no version", hn.as(pOwner, req{method: "DELETE", path: todoURL(trip, id), body: `{}`}), 400, "invalid_version")
	wantCode(t, "bad version", hn.as(pOwner, req{method: "DELETE", path: todoURL(trip, id), body: `{"version":"2"}`}), 400, "invalid_version")
	if snapshot(hn.store) != before {
		t.Fatal("a refused delete changed something")
	}

	wantCode(t, "delete", hn.as(pEditor, req{method: "DELETE", path: todoURL(trip, id), body: `{"version":2}`}), 204, "-")
	if rows := hn.store.todoRows(); len(rows) != 1 || rows[0].ID != keep {
		t.Fatalf("to-do rows after delete = %v, want only %d", rows, keep)
	}
	if len(hn.store.todoAssigneeRows()) != 1 || len(hn.store.todoTickRows()) != 0 {
		t.Fatalf("assignees %v ticks %v, want the other to-do's one assignee and no ticks", hn.store.todoAssigneeRows(), hn.store.todoTickRows())
	}
	wantCode(t, "again", hn.as(pOwner, req{method: "DELETE", path: todoURL(trip, id), body: `{"version":2}`}), 410, "item_gone")
}

func TestTodoAnswersAreNamedForTheRequester(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)
	seedDisplayName(hn.store, pOwner, "Ana")
	rec := hn.as(pOwner, req{method: "POST", path: todosURL(trip), body: body(todoBase(), "assignees", []string{pOwner, pViewer})})
	var got todoResp
	decode(t, rec.Body.String(), &got)
	if rec.Code != 201 || len(got.Todo.Assignees) != 2 || got.Todo.Assignees[0].Name != "Ana" || !got.Todo.Assignees[0].Mine ||
		got.Todo.Assignees[1].Name != "viewer" || got.Todo.Assignees[1].Mine {
		t.Fatalf("answer = %d %q", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "@x.y\",\"name\":\"viewer@") {
		t.Fatal("a name derived from an email carries an @")
	}
}
