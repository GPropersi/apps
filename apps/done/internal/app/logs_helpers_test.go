package app

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// logNow is the injected clock of the log tests: 12:00 in Los Angeles on Sunday 2026-12-27, so today is 2026-12-27 for
// a person on the default settings (Monday weeks, day ends at 3).
var logNow = time.Date(2026, 12, 27, 20, 0, 0, 0, time.UTC)

const logToday = "2026-12-27"

// logHarness builds a harness whose clock is the returned pointer, with once item 1 and counts item 2 (no target) both
// owned by testEmail.
func logHarness(t *testing.T) (*harness, *time.Time) {
	t.Helper()
	now := logNow
	hn := newHarnessWith(t, func(s *Server) { s.Now = func() time.Time { return now } })
	hn.store.seedItem(db.Item{ID: 1, Name: "Walk", Emoji: "x", Mode: "once", TargetKind: "none", SharingMode: "each"})
	hn.store.seedItemMember(db.ItemMember{ItemID: 1, Email: testEmail})
	hn.store.seedItem(db.Item{ID: 2, Name: "Pages", Emoji: "x", Mode: "counts", TargetKind: "none", SharingMode: "each"})
	hn.store.seedItemMember(db.ItemMember{ItemID: 2, Email: testEmail})
	return hn, &now
}

// lbAt builds an op body; extra is the kind's own key, e.g. `,"delta":1`.
func lbAt(tapped, opID, kind, day, extra string) string {
	return fmt.Sprintf(`{"v":1,"op_id":%q,"kind":%q,"day":%q,"tapped_at":%q%s}`, opID, kind, day, tapped, extra)
}

func lb(opID, kind, day, extra string) string {
	return lbAt(logNow.Format(time.RFC3339), opID, kind, day, extra)
}

func postLogAs(hn *harness, email string, itemID int, body string) *httptest.ResponseRecorder {
	hn.t.Helper()
	r := req{method: "POST", path: fmt.Sprintf("/api/items/%d/logs", itemID), json: true, body: body}
	if email != "" {
		r.header = map[string]string{"X-Test-Email": email}
	}
	return hn.do(r)
}

func postLog(hn *harness, itemID int, body string) *httptest.ResponseRecorder {
	hn.t.Helper()
	return postLogAs(hn, "", itemID, body)
}

// ok200 decodes a 200 write response.
func ok200(t *testing.T, rec *httptest.ResponseRecorder) logWriteJSON {
	t.Helper()
	if rec.Code != 200 {
		t.Fatalf("status %d body %q, want 200", rec.Code, rec.Body.String())
	}
	var res logWriteJSON
	decode(t, rec.Body.String(), &res)
	return res
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// storeState is every logs and applied_ops row, for "nothing was written" assertions.
type storeState struct {
	logs []db.Log
	ops  []db.AppliedOp
}

func snapState(s *fakeStore) storeState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return storeState{logs: append([]db.Log{}, s.logs...), ops: append([]db.AppliedOp{}, s.appliedOps...)}
}

func wantUnchanged(t *testing.T, name string, hn *harness, before storeState) {
	t.Helper()
	if after := snapState(hn.store); !reflect.DeepEqual(before, after) {
		t.Errorf("%s changed the store:\nbefore %+v\nafter  %+v", name, before, after)
	}
}

func testDay(s string) pgtype.Date {
	d, err := ParseDay(s)
	if err != nil {
		panic(err)
	}
	return toPGDate(d)
}

// seedCount stores a logs row for the person.
func seedCount(hn *harness, itemID int64, email, day string, count int32, note string) {
	l := db.Log{ItemID: itemID, Email: email, Day: testDay(day), Count: count}
	if note != "" {
		l.Note = pgtype.Text{String: note, Valid: true}
	}
	hn.store.seedLog(l)
}

// seedTargetItem stores a counts or once item with a target for testEmail (and otherEmail when together).
func seedTargetItem(hn *harness, id int64, mode, sharing, kind string, value, goal int32) {
	it := db.Item{ID: id, Name: "T", Emoji: "x", Mode: mode, TargetKind: kind, SharingMode: sharing}
	if kind != "none" {
		it.TargetValue = pgtype.Int4{Int32: value, Valid: true}
	}
	if goal > 0 {
		it.DailyGoal = pgtype.Int4{Int32: goal, Valid: true}
	}
	hn.store.seedItem(it)
	hn.store.seedItemMember(db.ItemMember{ItemID: id, Email: testEmail})
	if sharing == "together" {
		hn.store.seedItemMember(db.ItemMember{ItemID: id, Email: otherEmail})
	}
}

func ownRows(hn *harness, itemID int64, email string) []db.Log {
	var out []db.Log
	for _, l := range snapState(hn.store).logs {
		if l.ItemID == itemID && l.Email == email {
			out = append(out, l)
		}
	}
	return out
}
