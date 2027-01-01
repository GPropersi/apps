package app

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
	"github.com/gpropersi/apps/apps/trips/internal/platform"
)

// tickEnv is a harness whose tick clock the test sets per case, with one to-do on a ten-day trip.
type tickEnv struct {
	hn   *harness
	trip int64
	todo int64
	at   time.Time
}

func newTickEnv(t *testing.T) *tickEnv {
	t.Helper()
	e := &tickEnv{hn: newHarness(t), at: time.Date(2027, 1, 5, 12, 0, 0, 0, time.UTC)}
	e.trip, _ = seedTodoTripFull(e.hn)
	e.todo = e.hn.store.seedTodo(db.Todo{TripID: e.trip, Title: "Book", StartDate: dateOf("2027-03-01")}, pOwner)
	e.hn.srv.Todos.clock = platform.ClockFunc(func(context.Context) time.Time { return e.at })
	return e
}

// nullValue marshals to JSON null, so a test can send "done": null (a nil value omits the key).
type nullValue struct{}

func (nullValue) MarshalJSON() ([]byte, error) { return []byte("null"), nil }

var json0 = nullValue{}

// tick sends a tick; a nil done or op omits the key.
func (e *tickEnv) tick(who string, done any, op any) *httptest.ResponseRecorder {
	e.hn.t.Helper()
	m := map[string]any{}
	if done != nil {
		m["done"] = done
	}
	if op != nil {
		m["op_id"] = op
	}
	return e.hn.as(who, req{method: "PUT", path: todoURL(e.trip, e.todo) + "/done", body: body(m)})
}

func (e *tickEnv) mustTick(who string, done bool, op string) tickAnswer {
	e.hn.t.Helper()
	rec := e.tick(who, done, op)
	if rec.Code != 200 {
		e.hn.t.Fatalf("tick %s %v %s = %d %q", who, done, op, rec.Code, rec.Body.String())
	}
	var ans tickAnswer
	decode(e.hn.t, rec.Body.String(), &ans)
	return ans
}

// asJSON renders an answer for comparison (the structs hold pointers).
func asJSON(a tickAnswer) string {
	b, err := json.Marshal(a)
	if err != nil {
		return err.Error()
	}
	return string(b)
}

func TestTickSetsDoneAndRecordsWhoAndWhen(t *testing.T) {
	e := newTickEnv(t)
	ans := e.mustTick(pViewer, true, "a1")
	if !ans.Applied || !ans.Done || ans.TodoID != e.todo || ans.DoneBy == nil || ans.DoneBy.Name != "viewer" || !ans.DoneBy.Mine ||
		ans.DoneAt == nil || *ans.DoneAt != "2027-01-05T12:00:00Z" || ans.Previous.Done || ans.Previous.DoneBy != nil || ans.Previous.DoneAt != nil {
		t.Fatalf("tick = %+v", ans)
	}
	row := e.hn.store.todoRows()[0]
	if !row.Done || row.DoneBy.String != pViewer || row.Version != 1 {
		t.Fatalf("row = %+v", row)
	}
	if n := len(e.hn.store.todoTickRows()); n != 1 {
		t.Fatalf("tick rows = %d", n)
	}
}

func TestTickTwiceWithTwoOpIDsKeepsTheFirstResult(t *testing.T) {
	e := newTickEnv(t)
	e.mustTick(pViewer, true, "a1")
	e.at = e.at.Add(time.Hour)
	ans := e.mustTick(pEditor, true, "b1")
	if ans.Applied || !ans.Done || ans.DoneBy == nil || ans.DoneBy.Name != "viewer" || ans.DoneBy.Mine || *ans.DoneAt != "2027-01-05T12:00:00Z" {
		t.Fatalf("second tick = %+v", ans)
	}
	row := e.hn.store.todoRows()[0]
	if row.DoneBy.String != pViewer || !row.DoneAt.Time.Equal(time.Date(2027, 1, 5, 12, 0, 0, 0, time.UTC)) {
		t.Fatalf("row = %+v", row)
	}
	if n := len(e.hn.store.todoTickRows()); n != 1 {
		t.Fatalf("tick rows = %d, want 1 (a tick that changes nothing leaves no row)", n)
	}
	before := snapshot(e.hn.store)
	if again := e.mustTick(pEditor, true, "b1"); again.Applied || !again.Done {
		t.Fatalf("no-op retry = %+v", again)
	}
	if snapshot(e.hn.store) != before {
		t.Fatal("a no-op retry wrote something")
	}
}

func TestTickReplayReturnsTheFirstAnswerAndWritesNothing(t *testing.T) {
	e := newTickEnv(t)
	first := e.mustTick(pViewer, true, "a1")
	e.at = e.at.Add(time.Hour)
	e.mustTick(pEditor, false, "b1") // a newer tick from someone else lands
	before := snapshot(e.hn.store)
	e.at = e.at.Add(time.Hour)
	again := e.mustTick(pViewer, true, "a1")
	if asJSON(again) != asJSON(first) || !again.Applied {
		t.Fatalf("replay = %+v, first = %+v", again, first)
	}
	if snapshot(e.hn.store) != before {
		t.Fatal("a replay wrote something")
	}
	// The replay ignores what it now asks for: the stored answer is returned even when the body differs.
	odd := e.mustTick(pViewer, false, "a1")
	if !odd.Done || asJSON(odd) != asJSON(first) {
		t.Fatalf("replay with another want = %+v", odd)
	}
}

func TestTickOpIDIsPerPersonAndPerTodo(t *testing.T) {
	e := newTickEnv(t)
	other := e.hn.store.seedTodo(db.Todo{TripID: e.trip, Title: "Other", StartDate: dateOf("2027-03-01")}, pOwner)
	e.mustTick(pViewer, true, "same")
	e.at = e.at.Add(time.Minute)
	if ans := e.mustTick(pEditor, false, "same"); !ans.Applied || ans.Done {
		t.Fatalf("same id from another person = %+v", ans)
	}
	e.at = e.at.Add(time.Minute)
	rec := e.hn.as(pViewer, req{method: "PUT", path: todoURL(e.trip, other) + "/done", body: `{"done":true,"op_id":"same"}`})
	var ans tickAnswer
	decode(t, rec.Body.String(), &ans)
	if rec.Code != 200 || !ans.Applied || ans.TodoID != other {
		t.Fatalf("same id on another to-do = %d %q", rec.Code, rec.Body.String())
	}
	if n := len(e.hn.store.todoTickRows()); n != 3 {
		t.Fatalf("tick rows = %d, want 3", n)
	}
}

func TestUntickAfterTickReportsPrevious(t *testing.T) {
	e := newTickEnv(t)
	e.mustTick(pViewer, true, "a1")
	e.at = e.at.Add(time.Hour)
	ans := e.mustTick(pEditor, false, "b1")
	if !ans.Applied || ans.Done || ans.DoneBy == nil || ans.DoneBy.Name != "editor" || !ans.DoneBy.Mine ||
		!ans.Previous.Done || ans.Previous.DoneBy == nil || ans.Previous.DoneBy.Name != "viewer" || ans.Previous.DoneAt == nil ||
		*ans.Previous.DoneAt != "2027-01-05T12:00:00Z" {
		t.Fatalf("untick = %+v", ans)
	}
	row := e.hn.store.todoRows()[0]
	if row.Done || row.DoneBy.String != pEditor {
		t.Fatalf("row = %+v (done_by describes the last applied tick)", row)
	}
}

func TestTickStampedEarlierIsNotAppliedAndEqualApplies(t *testing.T) {
	e := newTickEnv(t)
	e.mustTick(pViewer, true, "a1")
	stored := e.hn.store.todoRows()[0]

	e.at = e.at.Add(-time.Second)
	ans := e.mustTick(pEditor, false, "b1")
	if ans.Applied || !ans.Done || ans.DoneBy.Name != "viewer" {
		t.Fatalf("earlier tick = %+v", ans)
	}
	if ticks := e.hn.store.todoTickRows(); len(ticks) != 1 || !ticks[0].Applied {
		t.Fatalf("tick rows = %+v, want only the applied call recorded", ticks)
	}
	if got := e.hn.store.todoRows()[0]; got.Done != stored.Done || got.DoneBy != stored.DoneBy || got.DoneAt != stored.DoneAt {
		t.Fatalf("state changed: %+v", got)
	}

	e.at = e.at.Add(time.Second) // exactly the stored done_at
	ans = e.mustTick(pEditor, false, "b2")
	if !ans.Applied || ans.Done || ans.DoneBy.Name != "editor" {
		t.Fatalf("equal-time tick = %+v", ans)
	}
}

func TestTickViewerCanTickAndAnEditWithTheOldVersionStillSucceeds(t *testing.T) {
	e := newTickEnv(t)
	e.mustTick(pViewer, true, "a1")
	if n := e.hn.store.todoRows()[0].Version; n != 1 {
		t.Fatalf("version after tick = %d", n)
	}
	wantCode(t, "viewer edit", e.hn.as(pViewer, req{method: "PUT", path: todoURL(e.trip, e.todo), body: todoPutBody}), 403, "role_denied")
	rec := e.hn.as(pOwner, req{method: "PUT", path: todoURL(e.trip, e.todo), body: todoPutBody})
	if rec.Code != 200 {
		t.Fatalf("edit with the old version = %d %q", rec.Code, rec.Body.String())
	}
	var got todoResp
	decode(t, rec.Body.String(), &got)
	if got.Todo.Version != 2 || !got.Todo.Done {
		t.Fatalf("edited = %+v", got.Todo)
	}
}

func TestTickValidation(t *testing.T) {
	e := newTickEnv(t)
	before := snapshot(e.hn.store)
	for name, c := range map[string]struct {
		done, op any
		code     string
	}{
		"missing done":  {nil, "op", "invalid_done"},
		"null done":     {json0, "op", "invalid_done"},
		"string done":   {"true", "op", "invalid_done"},
		"number done":   {1, "op", "invalid_done"},
		"both invalid":  {"yes", "", "invalid_done"},
		"missing op":    {true, nil, "invalid_op_id"},
		"empty op":      {true, "", "invalid_op_id"},
		"long op":       {true, strings.Repeat("a", 65), "invalid_op_id"},
		"bad chars op":  {true, "a b", "invalid_op_id"},
		"non-ascii op":  {true, "caf\u00e9", "invalid_op_id"},
		"non-string op": {true, 7, "invalid_op_id"},
		"newline in op": {true, "a\nb", "invalid_op_id"},
		"slash in op":   {true, "a/b", "invalid_op_id"},
	} {
		wantCode(t, name, e.tick(pViewer, c.done, c.op), 400, c.code)
	}
	if snapshot(e.hn.store) != before {
		t.Fatal("an invalid tick wrote something")
	}
	before = snapshot(e.hn.store)
	if ok := e.mustTick(pViewer, true, strings.Repeat("a", 64)); !ok.Applied {
		t.Error("a 64 character op id must work")
	}
	e.mustTick(pViewer, false, "A-b_9")
	if snapshot(e.hn.store) == before {
		t.Fatal("valid ticks wrote nothing")
	}
}

// TestTickErrorPrecedence pins the order: role and trip first, then the to-do, then done, then op_id; a replay is looked up
// only after the body parsed.
func TestTickErrorPrecedence(t *testing.T) {
	e := newTickEnv(t)
	e.mustTick(pViewer, true, "a1")
	wantCode(t, "stranger with a bad body", e.tick(pStranger, "yes", ""), 404, "trip_not_found")
	wantCode(t, "replay with a bad done", e.tick(pViewer, "yes", "a1"), 400, "invalid_done")
	wantCode(t, "owner deletes", e.hn.as(pOwner, req{method: "DELETE", path: todoURL(e.trip, e.todo), body: `{"version":1}`}), 204, "-")
	wantCode(t, "gone before a bad done", e.tick(pViewer, "yes", ""), 410, "item_gone")
}

// TestTickSubMicrosecondClockStillOrders proves equal-time-applies survives Postgres keeping only microseconds.
func TestTickSubMicrosecondClockStillOrders(t *testing.T) {
	e := newTickEnv(t)
	e.at = e.at.Add(400 * time.Nanosecond)
	e.mustTick(pViewer, true, "a1")
	e.at = e.at.Add(-300 * time.Nanosecond) // still the same microsecond
	if ans := e.mustTick(pEditor, false, "b1"); !ans.Applied || ans.Done {
		t.Fatalf("same-microsecond tick = %+v", ans)
	}
}

func TestTickOnAGoneTodoIsItemGone(t *testing.T) {
	e := newTickEnv(t)
	wantCode(t, "delete", e.hn.as(pOwner, req{method: "DELETE", path: todoURL(e.trip, e.todo), body: `{"version":1}`}), 204, "-")
	wantCode(t, "tick on deleted", e.tick(pViewer, true, "a1"), 410, "item_gone")
	wantCode(t, "leading zero", e.hn.as(pViewer, req{method: "PUT", path: tripURL(e.trip) + "/todos/01/done", body: `{"done":true,"op_id":"x"}`}), 410, "item_gone")
}

func TestTickByARemovedMemberIsRefusedAndOthersSeeFormerMember(t *testing.T) {
	e := newTickEnv(t)
	first := e.mustTick(pViewer, true, "a1")
	if first.DoneBy == nil || first.DoneBy.Name != "viewer" {
		t.Fatalf("first = %+v", first)
	}
	rec := e.hn.as(pOwner, req{method: "DELETE", path: tripURL(e.trip) + "/members", body: `{"email":"` + pViewer + `"}`})
	if rec.Code != 200 {
		t.Fatalf("remove member = %d %q", rec.Code, rec.Body.String())
	}
	e.at = e.at.Add(time.Hour)
	ans := e.mustTick(pEditor, false, "b1")
	if !ans.Applied || !ans.Previous.Done || ans.Previous.DoneBy == nil || ans.Previous.DoneBy.Name != "former member" || ans.Previous.DoneBy.Mine {
		t.Fatalf("after removal = %+v", ans)
	}
	// The removed person's own replay is a 404, not a stored answer.
	wantCode(t, "removed replay", e.tick(pViewer, true, "a1"), 404, "trip_not_found")
}

func TestTickLogsOneLine(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	trip, _ := seedTodoTripFull(hn)
	id := hn.store.seedTodo(db.Todo{TripID: trip, Title: "Book", StartDate: dateOf("2027-03-01")}, pOwner)
	rec := hn.as(pViewer, req{method: "PUT", path: todoURL(trip, id) + "/done", body: `{"done":true,"op_id":"log1"}`})
	if rec.Code != 200 {
		t.Fatalf("tick = %d %q", rec.Code, rec.Body.String())
	}
	if n := strings.Count(hn.logs.String(), "todo tick"); n != 1 || !strings.Contains(hn.logs.String(), "applied=true") {
		t.Fatalf("log = %q", hn.logs.String())
	}
}
