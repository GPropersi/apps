package app

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// testItem is decoded with its own tags, so a renamed server key fails here.
type testItem struct {
	ID          int64  `json:"id"`
	Name        string `json:"name"`
	Emoji       string `json:"emoji"`
	Color       int    `json:"color"`
	Mode        string `json:"mode"`
	TargetKind  string `json:"target_kind"`
	TargetValue *int   `json:"target_value"`
	DailyGoal   *int   `json:"daily_goal"`
	SharingMode string `json:"sharing_mode"`
	Archived    bool   `json:"archived"`
	HasLogs     bool   `json:"has_logs"`
}

type testItems struct {
	Items []testItem `json:"items"`
}

// otherEmail is a second person, for isolation tests.
const otherEmail = "other@example.test"

// seedViewerItem seeds an item and the viewer's membership of it.
func seedViewerItem(s *fakeStore, id int64, name, email string, position int64, archived bool) {
	s.seedItem(db.Item{ID: id, Name: name, Emoji: "x", Color: 2, Mode: "once", TargetKind: "none", SharingMode: "each"})
	m := db.ItemMember{ItemID: id, Email: email, Position: position}
	if archived {
		m.ArchivedAt = pgtype.Timestamptz{Valid: true}
	}
	s.seedItemMember(m)
}

func TestListItemsEmptyIsArray(t *testing.T) {
	hn := newHarness(t)
	rec := hn.do(req{method: "GET", path: "/api/items"})
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"items":[]}` {
		t.Fatalf("empty list = %d %q", rec.Code, rec.Body.String())
	}
}

func TestListItemsOrderAndArchivedPerPerson(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 3, "c", testEmail, 1, false)
	seedViewerItem(hn.store, 1, "a", testEmail, 2, true)
	seedViewerItem(hn.store, 2, "b", testEmail, 2, false)
	hn.store.seedItemMember(db.ItemMember{ItemID: 1, Email: otherEmail, Position: 0})
	hn.store.seedLog(db.Log{ItemID: 2, Email: testEmail, Count: 1})
	rec := hn.do(req{method: "GET", path: "/api/items"})
	if rec.Code != 200 {
		t.Fatalf("list = %d %q", rec.Code, rec.Body.String())
	}
	var got testItems
	decode(t, rec.Body.String(), &got)
	var order []int64
	for _, it := range got.Items {
		order = append(order, it.ID)
	}
	if len(order) != 3 || order[0] != 3 || order[1] != 1 || order[2] != 2 {
		t.Fatalf("order = %v, want [3 1 2] (position then id)", order)
	}
	if !got.Items[1].Archived || got.Items[0].Archived || got.Items[2].Archived {
		t.Fatalf("archived flags = %+v", got.Items)
	}
	if got.Items[0].HasLogs || got.Items[1].HasLogs || !got.Items[2].HasLogs {
		t.Fatalf("has_logs flags = %+v, want only item 2", got.Items)
	}
	// The second member archived nothing: they see item 1 unarchived.
	rec = hn.do(req{method: "GET", path: "/api/items", header: map[string]string{"X-Test-Email": otherEmail}})
	var other testItems
	decode(t, rec.Body.String(), &other)
	if len(other.Items) != 1 || other.Items[0].ID != 1 || other.Items[0].Archived {
		t.Fatalf("second member list = %+v", other.Items)
	}
}

func TestGetItemShape(t *testing.T) {
	hn := newHarness(t)
	hn.store.seedItem(db.Item{ID: 7, Name: "Run", Emoji: "R", Color: 4, Mode: "counts", TargetKind: "days",
		TargetValue: pgtype.Int4{Int32: 3, Valid: true}, DailyGoal: pgtype.Int4{Int32: 2, Valid: true}, SharingMode: "each"})
	hn.store.seedItemMember(db.ItemMember{ItemID: 7, Email: testEmail})
	hn.store.seedLog(db.Log{ItemID: 7, Email: testEmail, Count: 0, Note: pgtype.Text{String: "x", Valid: true}})
	rec := hn.do(req{method: "GET", path: "/api/items/7"})
	if rec.Code != 200 {
		t.Fatalf("get = %d %q", rec.Code, rec.Body.String())
	}
	var raw map[string]json.RawMessage
	decode(t, rec.Body.String(), &raw)
	for _, k := range []string{"id", "name", "emoji", "color", "mode", "target_kind", "target_value", "daily_goal", "sharing_mode", "archived", "has_logs"} {
		if _, ok := raw[k]; !ok {
			t.Errorf("key %q missing from %q", k, rec.Body.String())
		}
	}
	if len(raw) != 11 {
		t.Errorf("keys = %d, want exactly 11: %q", len(raw), rec.Body.String())
	}
	var it testItem
	decode(t, rec.Body.String(), &it)
	if it.ID != 7 || it.Name != "Run" || it.Emoji != "R" || it.Color != 4 || it.Mode != "counts" || it.TargetKind != "days" ||
		it.TargetValue == nil || *it.TargetValue != 3 || it.DailyGoal == nil || *it.DailyGoal != 2 ||
		it.SharingMode != "each" || it.Archived || !it.HasLogs {
		t.Fatalf("item = %+v", it)
	}
}

func TestGetItemNullTargetsAndNoLogs(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "a", testEmail, 1, false)
	rec := hn.do(req{method: "GET", path: "/api/items/1"})
	if !strings.Contains(rec.Body.String(), `"target_value":null`) || !strings.Contains(rec.Body.String(), `"daily_goal":null`) {
		t.Fatalf("unset targets must be null: %q", rec.Body.String())
	}
	var it testItem
	decode(t, rec.Body.String(), &it)
	if it.HasLogs || it.TargetValue != nil || it.DailyGoal != nil {
		t.Fatalf("item = %+v", it)
	}
}

func TestGetItemNotFoundBodiesAreIdentical(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "theirs", otherEmail, 1, false)
	var bodies []string
	for _, path := range []string{"/api/items/1", "/api/items/99", "/api/items/abc", "/api/items/0", "/api/items/-4", "/api/items/99999999999999999999", "/api/items/+1", "/api/items/01"} {
		rec := hn.do(req{method: "GET", path: path})
		if rec.Code != 404 {
			t.Fatalf("%s = %d, want 404", path, rec.Code)
		}
		wantError(t, rec.Code, rec.Body.String(), "not_found", rec)
		bodies = append(bodies, rec.Body.String())
	}
	for _, b := range bodies[1:] {
		if b != bodies[0] {
			t.Fatalf("404 bodies differ: %q vs %q", b, bodies[0])
		}
	}
}

func TestItemReadsStoreFailureIs500(t *testing.T) {
	hn := newHarness(t)
	hn.store.failGetViewerItem = errBoom
	hn.store.failListViewerItems = errBoom
	for _, path := range []string{"/api/items", "/api/items/1"} {
		rec := hn.do(req{method: "GET", path: path})
		if rec.Code != 500 {
			t.Fatalf("%s = %d, want 500", path, rec.Code)
		}
		wantError(t, rec.Code, rec.Body.String(), "internal", rec)
	}
}

func TestFakeItemHasLogsAgreesWithRows(t *testing.T) {
	s := newFakeStore()
	s.seedLog(db.Log{ItemID: 2, Email: testEmail, Count: 1})
	for id, want := range map[int64]bool{1: false, 2: true} {
		got, err := s.ItemHasLogs(t.Context(), id)
		if err != nil || got != want {
			t.Errorf("ItemHasLogs(%d) = %v, %v; want %v", id, got, err, want)
		}
	}
}
