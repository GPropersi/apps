package app

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

func TestTodoEndDate(t *testing.T) {
	trip := db.Trip{StartDate: dateOf("2027-03-01"), EndDate: dateOf("2027-03-10")}
	stay := db.Item{Type: "stay", StartDate: dateOf("2027-03-04"), EndDate: dateOf("2027-03-08")}
	travel := db.Item{Type: "travel", StartDate: dateOf("2027-03-02"), EndDate: dateOf("2027-03-03")}
	food := db.Item{Type: "food", StartDate: dateOf("2027-03-05")}
	due := db.Todo{DueDate: dateOf("2027-03-07")}
	for _, c := range []struct {
		name   string
		todo   db.Todo
		linked *db.Item
		want   string
	}{
		{"linked plan", db.Todo{}, &food, "2027-03-05"},
		{"linked plan beats the due date", due, &food, "2027-03-05"},
		{"due date only", due, nil, "2027-03-07"},
		{"neither: the trip's last day", db.Todo{}, nil, "2027-03-10"},
		{"linked stay uses its start date", due, &stay, "2027-03-04"},
		{"linked travel item uses its start date", db.Todo{}, &travel, "2027-03-02"},
	} {
		if got := todoEndDate(c.todo, c.linked, trip); got != c.want {
			t.Errorf("%s: end date %q, want %q", c.name, got, c.want)
		}
	}
}

func TestTodoJSONNamesAndOrdersAssignees(t *testing.T) {
	trip := db.Trip{EndDate: dateOf("2027-03-10")}
	todo := db.Todo{ID: 4, Title: "x", StartDate: dateOf("2027-03-01"), Cadence: "daily", Version: 2,
		DoneBy: pgtype.Text{String: "gone@x.y", Valid: true}, Done: true}
	rows := []db.ListTodoAssigneesRow{{TodoID: 4, Email: "b@x.y", Name: ""}, {TodoID: 4, Email: "a@x.y", Name: "Zed"},
		{TodoID: 4, Email: "c@x.y", Name: "Ana"}}
	got := todoJSON(todo, nil, trip, rows, todoPeople{"a@x.y": "Zed"}, "b@x.y")
	names := ""
	for _, a := range got.Assignees {
		names += a.Name + ":"
	}
	if names != "Ana:b:Zed:" || !got.Assignees[1].Mine || got.Assignees[0].Mine {
		t.Errorf("assignees %+v", got.Assignees)
	}
	if got.DoneBy == nil || got.DoneBy.Name != formerMember || got.DoneBy.Mine {
		t.Errorf("done_by %+v, want the former member", got.DoneBy)
	}
	if got.DueDate != nil || got.ItemID != nil || got.DoneAt != nil {
		t.Errorf("optional fields %+v should be null", got)
	}
}

func TestTodoServiceCannotReachAnotherTripsTodo(t *testing.T) {
	hn := newHarness(t)
	mine := seedLong(hn.store)
	theirs := seedLong(hn.store)
	id := hn.store.seedTodo(db.Todo{TripID: theirs, Title: "Book", StartDate: dateOf("2027-03-01")}, pOwner)
	ctx := context.Background()
	req := todoRequest{Title: rawJSON(`"x"`), StartDate: rawJSON(`"2027-03-01"`), Assignees: rawJSON(`[]`), Version: rawJSON(`1`)}
	if _, err := hn.srv.Todos.UpdateTodo(ctx, pOwner, mine, id, req); !errors.Is(err, errItemGone) {
		t.Errorf("update across trips = %v, want errItemGone", err)
	}
	if err := hn.srv.Todos.DeleteTodo(ctx, pOwner, mine, id, req); !errors.Is(err, errItemGone) {
		t.Errorf("delete across trips = %v, want errItemGone", err)
	}
	if len(hn.store.todoRows()) != 1 {
		t.Fatal("a to-do of another trip changed")
	}
}

func TestParseAssigneesNormalises(t *testing.T) {
	got, err := parseAssignees(rawJSON(`[" A@X.Y ","b@x.y"]`))
	if err != nil || len(got) != 2 || got[0] != "a@x.y" || got[1] != "b@x.y" {
		t.Fatalf("parseAssignees = %v, %v", got, err)
	}
	for _, bad := range []string{`"a@x.y"`, `{}`, `[1]`, `[null]`, `[""]`, `["a@x.y","A@x.y"]`} {
		if _, err := parseAssignees(rawJSON(bad)); validationCode(t, err) != "invalid_assignees" {
			t.Errorf("parseAssignees(%s) accepted", bad)
		}
	}
}
