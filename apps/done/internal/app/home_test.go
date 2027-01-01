package app

import (
	"encoding/json"
	"errors"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// homeNow is 2026-06-10 (a Wednesday) 12:00 UTC: every default-zone viewer's logical day is 2026-06-10.
var homeNow = time.Date(2026, 6, 10, 12, 0, 0, 0, time.UTC)

func homeHarness(t *testing.T) *harness {
	t.Helper()
	return newHarnessWith(t, func(s *Server) { s.Now = func() time.Time { return homeNow } })
}

func decodeHome(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	if rec.Code != 200 {
		t.Fatalf("home = %d %s, want 200", rec.Code, rec.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("home body: %v", err)
	}
	return out
}

func seedHomeItem(s *fakeStore, id int64, mode, sharing string, members ...string) {
	s.seedItem(db.Item{ID: id, Name: "n", Emoji: "x", Color: 1, Mode: mode, TargetKind: "none", SharingMode: sharing})
	for i, m := range members {
		s.seedItemMember(db.ItemMember{ItemID: id, Email: m, JoinedAt: pgtype.Timestamptz{Time: homeNow.Add(time.Duration(i) * time.Minute), Valid: true}})
	}
}

func seedHomeLog(s *fakeStore, id int64, email, day string, count int32) {
	d, _ := ParseDay(day)
	s.seedLog(db.Log{ItemID: id, Email: email, Day: toPGDate(d), Count: count})
}

func TestHomeEmptyIsAnArray(t *testing.T) {
	hn := homeHarness(t)
	out := decodeHome(t, hn.do(req{method: "GET", path: "/api/home"}))
	items, ok := out["items"].([]any)
	if !ok || len(items) != 0 {
		t.Fatalf("items = %#v, want []", out["items"])
	}
	if out["today"] != "2026-06-10" {
		t.Fatalf("today = %v", out["today"])
	}
}

func TestHomeSettingsMatchGetSettings(t *testing.T) {
	hn := homeHarness(t)
	check := checkHomeSettings
	check(t, hn, "no row", true)
	if rec := hn.do(req{method: "PATCH", path: "/api/settings", json: true, body: `{"day_ends_at":2}`}); rec.Code != 200 {
		t.Fatalf("patch day_ends_at = %d %s", rec.Code, rec.Body.String())
	}
	check(t, hn, "after non-zone patch", true)
	if rec := hn.do(req{method: "PATCH", path: "/api/settings", json: true, body: `{"time_zone":"Europe/Paris"}`}); rec.Code != 200 {
		t.Fatalf("patch time_zone = %d %s", rec.Code, rec.Body.String())
	}
	check(t, hn, "after time_zone patch", false)
}

// checkHomeSettings asserts /api/home's settings block equals GET /api/settings and carries the wanted is_default.
func checkHomeSettings(t *testing.T, hn *harness, step string, wantDefault bool) {
	t.Helper()
	home := decodeHome(t, hn.do(req{method: "GET", path: "/api/home"}))
	var settings map[string]any
	if err := json.Unmarshal(hn.do(req{method: "GET", path: "/api/settings"}).Body.Bytes(), &settings); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(home["settings"], settings) {
		t.Fatalf("%s: home settings %v != GET /api/settings %v", step, home["settings"], settings)
	}
	if settings["is_default"] != wantDefault {
		t.Fatalf("%s: is_default = %v, want %v", step, settings["is_default"], wantDefault)
	}
}

func TestHomeTileFromFakes(t *testing.T) {
	hn := homeHarness(t)
	a, b := "a@example.test", "b@example.test"
	// Together counts item: the viewer 3, a 2, b nothing -> day_total 5, by lists the viewer and a in join order.
	seedHomeItem(hn.store, 1, "counts", "together", testEmail, a, b)
	seedHomeLog(hn.store, 1, testEmail, "2026-06-10", 3)
	seedHomeLog(hn.store, 1, a, "2026-06-10", 2)
	// Each once item: a's row changes nothing for the viewer but a is still in by.
	seedHomeItem(hn.store, 2, "once", "each", testEmail, a)
	seedHomeLog(hn.store, 2, a, "2026-06-10", 1)
	// Together once item logged by two members: day_total 1.
	seedHomeItem(hn.store, 3, "once", "together", testEmail, a)
	seedHomeLog(hn.store, 3, testEmail, "2026-06-10", 1)
	seedHomeLog(hn.store, 3, a, "2026-06-10", 1)
	// An item the viewer is not on.
	seedHomeItem(hn.store, 4, "once", "each", a)
	seedHomeLog(hn.store, 4, a, "2026-06-10", 1)

	out := decodeHome(t, hn.do(req{method: "GET", path: "/api/home"}))
	items := out["items"].([]any)
	if len(items) != 3 {
		t.Fatalf("items = %d, want 3", len(items))
	}
	today := func(i int) map[string]any { return items[i].(map[string]any)["today"].(map[string]any) }
	if today(0)["day_total"] != float64(5) || today(0)["count"] != float64(3) || today(0)["done"] != true {
		t.Fatalf("together counts today = %v", today(0))
	}
	by := today(0)["by"].([]any)
	if len(by) != 2 || by[0].(map[string]any)["email"] != testEmail || by[1].(map[string]any)["email"] != a {
		t.Fatalf("together counts by = %v", by)
	}
	if today(1)["day_total"] != float64(0) || today(1)["done"] != false || len(today(1)["by"].([]any)) != 1 {
		t.Fatalf("each once today = %v", today(1))
	}
	if today(2)["day_total"] != float64(1) || len(today(2)["by"].([]any)) != 2 {
		t.Fatalf("together once today = %v", today(2))
	}
	if items[0].(map[string]any)["week"] != nil {
		t.Fatal("week must be null for target_kind none")
	}
}

func TestHomeStoreFailuresAre500(t *testing.T) {
	for name, set := range map[string]func(*fakeStore){
		"get settings":         func(s *fakeStore) { s.failGetUserSettings = errBoom },
		"list items":           func(s *fakeStore) { s.failListViewerItems = errBoom },
		"list members":         func(s *fakeStore) { s.failListViewerItemMembers = errBoom },
		"list today logs":      func(s *fakeStore) { s.failListViewerTodayLogs = errBoom },
		"list week totals":     func(s *fakeStore) { s.failListViewerWeekTotals = errBoom },
		"bad stored zone":      func(s *fakeStore) { s.seedUserSettings(badZoneSettings()) },
		"bad stored weekstart": func(s *fakeStore) { s.seedUserSettings(badWeekStartSettings()) },
	} {
		t.Run(name, func(t *testing.T) {
			hn := homeHarness(t)
			seedHomeItem(hn.store, 1, "once", "each", testEmail)
			set(hn.store)
			rec := hn.do(req{method: "GET", path: "/api/home"})
			wantError(t, rec.Code, rec.Body.String(), "internal", rec)
			if rec.Code != 500 {
				t.Fatalf("status = %d, want 500", rec.Code)
			}
		})
	}
}

func badZoneSettings() db.UserSetting {
	row := defaultSettings(testEmail)
	row.TimeZone = "Not/AZone"
	return row
}

func badWeekStartSettings() db.UserSetting {
	row := defaultSettings(testEmail)
	row.WeekStart = "funday"
	return row
}

func TestHomeStoreCallsAreFixed(t *testing.T) {
	if one, three := homeStoreCalls(t, 1), homeStoreCalls(t, 3); one != three || one != 4 {
		t.Fatalf("store calls = %d with 1 item, %d with 3 items, want 4 both", one, three)
	}
}

// homeStoreCalls is the number of counted store calls one GET /api/home makes with n items.
func homeStoreCalls(t *testing.T, n int) int {
	t.Helper()
	hn := homeHarness(t)
	for i := 1; i <= n; i++ {
		seedHomeItem(hn.store, int64(i), "once", "each", testEmail, "a@example.test")
		seedHomeLog(hn.store, int64(i), testEmail, "2026-06-10", 1)
	}
	hn.store.storeCalls = 0
	if rec := hn.do(req{method: "GET", path: "/api/home"}); rec.Code != 200 {
		t.Fatalf("home = %d", rec.Code)
	}
	return hn.store.storeCalls
}

func TestHomeErrorTypeIsNotLeaked(t *testing.T) {
	hn := newHarnessLogged(t, func(s *Server) { s.Now = func() time.Time { return homeNow } })
	hn.store.failListViewerItems = errors.New("secret-detail")
	hn.do(req{method: "GET", path: "/api/home"})
	if got := hn.logs.String(); !strings.Contains(got, "home failed") || strings.Contains(got, "secret-detail") {
		t.Fatalf("log = %q", got)
	}
}
