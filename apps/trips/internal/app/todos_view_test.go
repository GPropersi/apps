package app

import (
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// todoViewResp decodes only the parts of the trip view these tests read; Todos is a pointer so a missing key differs
// from an empty list.
type todoViewResp struct {
	Todos   *[]todoOut   `json:"todos"`
	Members *[]memberOut `json:"members"`
}

func viewTodoResp(t *testing.T, hn *harness, who string, trip int64) (todoViewResp, string) {
	t.Helper()
	rec := hn.as(who, req{method: "GET", path: viewURL(trip)})
	if rec.Code != 200 {
		t.Fatalf("view = %d %q", rec.Code, rec.Body.String())
	}
	var got todoViewResp
	decode(t, rec.Body.String(), &got)
	return got, rec.Body.String()
}

func todoByID(t *testing.T, todos []todoOut, id int64) todoOut {
	t.Helper()
	for _, td := range todos {
		if td.ID == id {
			return td
		}
	}
	t.Fatalf("to-do %d not in the view", id)
	return todoOut{}
}

func TestViewSendsEmptyTodosAsAnEmptyList(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)
	got, raw := viewTodoResp(t, hn, pViewer, trip)
	if got.Todos == nil || len(*got.Todos) != 0 || !strings.Contains(raw, `"todos":[]`) {
		t.Fatalf("todos = %+v in %q, want []", got.Todos, raw)
	}
}

func TestViewListsTodosWithEndDateAndCurrentAssigneesOnly(t *testing.T) {
	hn := newHarness(t)
	trip, item := seedTodoTripFull(hn) // trip 2027-03-01..2027-03-10, plan on 2027-03-05
	seedDisplayName(hn.store, pEditor, "Ed")
	linked := hn.store.seedTodo(db.Todo{TripID: trip, ItemID: pgInt8(item), Title: "A", StartDate: dateOf("2027-02-01"),
		DueDate: dateOf("2027-02-20")}, pEditor, pOwner, pStranger) // the stranger is no member
	due := hn.store.seedTodo(db.Todo{TripID: trip, Title: "B", StartDate: dateOf("2027-02-01"), DueDate: dateOf("2027-02-20")})
	plain := hn.store.seedTodo(db.Todo{TripID: trip, Title: "C", StartDate: dateOf("2027-02-01")})
	got, _ := viewTodoResp(t, hn, pEditor, trip)
	if got.Todos == nil || len(*got.Todos) != 3 {
		t.Fatalf("todos = %+v", got.Todos)
	}
	todos := *got.Todos
	if todos[0].ID != linked || todos[1].ID != due || todos[2].ID != plain {
		t.Fatalf("order = %d %d %d, want id order %d %d %d", todos[0].ID, todos[1].ID, todos[2].ID, linked, due, plain)
	}
	if a := todoByID(t, todos, linked); a.EndDate != "2027-03-05" || a.ItemID == nil || *a.ItemID != item {
		t.Errorf("linked to-do = %+v, want the plan's date", a)
	} else if len(a.Assignees) != 2 || a.Assignees[0].Name != "Ed" || !a.Assignees[0].Mine || a.Assignees[1].Name != "owner" || a.Assignees[1].Mine {
		t.Errorf("assignees = %+v, want Ed (mine) then owner, and not the stranger", a.Assignees)
	}
	if b := todoByID(t, todos, due); b.EndDate != "2027-02-20" || b.Assignees == nil || len(b.Assignees) != 0 {
		t.Errorf("due to-do = %+v, want the due date and an empty assignee list", b)
	}
	if c := todoByID(t, todos, plain); c.EndDate != "2027-03-10" {
		t.Errorf("plain to-do = %+v, want the trip's last day", c)
	}
}

func TestViewMembersCarryANonEmptyName(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)
	seedDisplayName(hn.store, pEditor, "Ed")
	got, _ := viewTodoResp(t, hn, pOwner, trip)
	if got.Members == nil || len(*got.Members) == 0 {
		t.Fatal("no members in the view")
	}
	for _, m := range *got.Members {
		want := strings.Split(m.Email, "@")[0]
		if m.Email == pEditor {
			want = "Ed"
		}
		if m.Name != want {
			t.Errorf("member %s name = %q, want %q", m.Email, m.Name, want)
		}
	}
}

// wantMemberNames sends a member write as the owner and requires every member in the answer to carry its exact name.
func wantMemberNames(t *testing.T, hn *harness, trip int64, label, method, body string, want map[string]string) {
	t.Helper()
	rec := hn.as(pOwner, req{method: method, path: membersURL(trip), body: body})
	if rec.Code != 200 && rec.Code != 201 {
		t.Fatalf("%s = %d %q", label, rec.Code, rec.Body.String())
	}
	var ans struct {
		Members []memberOut `json:"members"`
	}
	decode(t, rec.Body.String(), &ans)
	if len(ans.Members) == 0 {
		t.Fatalf("%s: no members in %q", label, rec.Body.String())
	}
	for _, m := range ans.Members {
		exp, ok := want[m.Email]
		if !ok {
			exp = strings.Split(m.Email, "@")[0]
		}
		if m.Name != exp {
			t.Errorf("%s: member %s name = %q, want %q", label, m.Email, m.Name, exp)
		}
	}
}

func TestMemberWriteAnswersCarryName(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)
	seedDisplayName(hn.store, "new@x.y", "Newcomer")
	names := map[string]string{"new@x.y": "Newcomer"} // everyone else is named by the local part of the email
	wantMemberNames(t, hn, trip, "add", "POST", `{"email":"new@x.y"}`, names)
	wantMemberNames(t, hn, trip, "role", "PUT", `{"email":"new@x.y","role":"editor"}`, names)
	wantMemberNames(t, hn, trip, "remove", "DELETE", `{"email":"new@x.y"}`, names)
}

func TestViewFailsWholeWhenATodoReadFails(t *testing.T) {
	for _, c := range []struct {
		label string
		set   func(*fakeStore)
	}{
		{"todo list", func(s *fakeStore) { s.failTodoListStore = errBoom }},
		{"assignee list", func(s *fakeStore) { s.failTodoAssigneeStore = errBoom }},
	} {
		hn := newHarness(t)
		trip, _ := seedTodoTripFull(hn)
		hn.store.seedTodo(db.Todo{TripID: trip, Title: "Book", StartDate: dateOf("2027-03-01")}, pOwner)
		c.set(hn.store)
		rec := hn.as(pOwner, req{method: "GET", path: viewURL(trip)})
		wantPlainError(t, c.label, rec, 500, "internal")
	}
}

func TestPlanDeleteAndPersonRemovalRollBackWhenTheTodoWriteFails(t *testing.T) {
	hn := newHarness(t)
	trip, item := seedTodoTripFull(hn)
	hn.store.seedTodo(db.Todo{TripID: trip, ItemID: pgInt8(item), Title: "Book", StartDate: dateOf("2027-02-01")}, pViewer)
	hn.store.failTodoStore = errBoom
	before := snapshot(hn.store)
	wantPlainError(t, "delete item", hn.as(pOwner, req{method: "DELETE", path: itemURL(trip, item), body: `{"version":1}`}), 500, "internal")
	wantPlainError(t, "remove member", hn.as(pOwner, req{method: "DELETE", path: membersURL(trip), body: `{"email":"` + pViewer + `"}`}), 500, "internal")
	if snapshot(hn.store) != before {
		t.Fatal("a failed to-do write left the plan delete or the member removal half done")
	}
}

func TestDeletingAPlanKeepsItsTodoUnlinkedAndBumped(t *testing.T) {
	hn := newHarness(t)
	trip, item := seedTodoTripFull(hn)
	id := hn.store.seedTodo(db.Todo{TripID: trip, ItemID: pgInt8(item), Title: "Book", StartDate: dateOf("2027-02-01"),
		DueDate: dateOf("2027-02-20"), Version: 4}, pOwner)
	other := seedFood(hn.store, trip, "Other", "2027-03-06", 1)
	bystander := hn.store.seedTodo(db.Todo{TripID: trip, ItemID: pgInt8(other), Title: "Keep", StartDate: dateOf("2027-02-01"), Version: 3}, pOwner)
	rec := hn.as(pOwner, req{method: "DELETE", path: itemURL(trip, item), body: `{"version":1}`})
	if rec.Code != 204 {
		t.Fatalf("delete item = %d %q", rec.Code, rec.Body.String())
	}
	got, _ := viewTodoResp(t, hn, pOwner, trip)
	td := todoByID(t, *got.Todos, id)
	if td.ItemID != nil || td.Version != 5 || td.EndDate != "2027-02-20" {
		t.Fatalf("to-do after the plan's delete = %+v, want item null, version 5, end date the due date", td)
	}
	if by := todoByID(t, *got.Todos, bystander); by.ItemID == nil || *by.ItemID != other || by.Version != 3 {
		t.Fatalf("a to-do of another plan = %+v, want it untouched", by)
	}
	if len(td.Assignees) != 1 {
		t.Fatalf("assignees after the plan's delete = %+v, want them kept", td.Assignees)
	}
}

func TestUndoOfAddToPlanKeepsAndUnlinksTheTodo(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)
	idea := seedIdeaBy(hn.store, trip, pViewer, "Tapas")
	it := convertOK(t, hn, pEditor, trip, idea, `{"version":1,"start_date":"2027-03-04"}`)
	id := hn.store.seedTodo(db.Todo{TripID: trip, ItemID: pgInt8(it.ID), Title: "Book", StartDate: dateOf("2027-02-01"), Version: 1}, pOwner)
	if rec := undoAdd(hn, pEditor, trip, it.ID); rec.Code != 200 {
		t.Fatalf("undo = %d %q", rec.Code, rec.Body.String())
	}
	got, _ := viewTodoResp(t, hn, pOwner, trip)
	td := todoByID(t, *got.Todos, id)
	if td.ItemID != nil || td.Version != 2 || td.EndDate != "2027-03-10" {
		t.Fatalf("to-do after the undo = %+v, want item null, version 2, end date the trip's last day", td)
	}
}

func TestRemovingAPersonDropsTheirAssignmentAndNamesTheirTickFormerMember(t *testing.T) {
	hn := newHarness(t)
	trip, _ := seedTodoTripFull(hn)
	id := hn.store.seedTodo(db.Todo{TripID: trip, Title: "Book", StartDate: dateOf("2027-02-01"),
		Done: true, DoneBy: pgtype.Text{String: pViewer, Valid: true}, DoneAt: pgtype.Timestamptz{Time: time.Date(2027, 2, 2, 9, 0, 0, 0, time.UTC), Valid: true}},
		pViewer, pOwner)
	got, _ := viewTodoResp(t, hn, pOwner, trip)
	if td := todoByID(t, *got.Todos, id); len(td.Assignees) != 2 || td.DoneBy == nil || td.DoneBy.Name != "viewer" {
		t.Fatalf("before removal = %+v", td)
	}
	ticks := len(hn.store.todoTickRows())
	body := `{"email":"` + pViewer + `"}`
	if rec := hn.as(pOwner, req{method: "DELETE", path: membersURL(trip), body: body}); rec.Code != 200 {
		t.Fatalf("remove = %d %q", rec.Code, rec.Body.String())
	}
	got, _ = viewTodoResp(t, hn, pOwner, trip)
	td := todoByID(t, *got.Todos, id)
	if len(td.Assignees) != 1 || td.Assignees[0].Email != pOwner || td.DoneBy == nil || td.DoneBy.Name != "former member" || td.DoneBy.Mine {
		t.Fatalf("after removal = %+v, want only the owner assigned and the tick by a former member", td)
	}
	if len(hn.store.todoTickRows()) != ticks {
		t.Fatal("removing a person changed the tick history")
	}
	for _, a := range hn.store.todoAssigneeRows() {
		if a.Email == pViewer {
			t.Fatal("the removed person's assignee row remains")
		}
	}
	// Re-adding the person names them again on the tick (the tick history was kept).
	if rec := hn.as(pOwner, req{method: "POST", path: membersURL(trip), body: body}); rec.Code != 201 && rec.Code != 200 {
		t.Fatalf("re-add = %d %q", rec.Code, rec.Body.String())
	}
	got, _ = viewTodoResp(t, hn, pOwner, trip)
	if td := todoByID(t, *got.Todos, id); td.DoneBy == nil || td.DoneBy.Name != "viewer" || len(td.Assignees) != 1 {
		t.Fatalf("after re-add = %+v, want the name back and no assignment", td)
	}
}
