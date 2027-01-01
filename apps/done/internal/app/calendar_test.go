package app

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// laHarness runs the server at 2027-01-01T05:00Z for an America/Los_Angeles viewer, whose logical day is 2026-12-31 (a
// UTC-date default would say 2027-01).
func laHarness(t *testing.T) *harness {
	t.Helper()
	hn := newHarnessWith(t, func(s *Server) { s.Now = func() time.Time { return time.Date(2027, 1, 1, 5, 0, 0, 0, time.UTC) } })
	row := defaultSettings(testEmail)
	row.TimeZone = "America/Los_Angeles"
	hn.store.seedUserSettings(row)
	return hn
}

func decodeBody(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	if rec.Code != 200 {
		t.Fatalf("status = %d %s, want 200", rec.Code, rec.Body.String())
	}
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestMonthAndCalendarBadMonthIs400(t *testing.T) {
	hn := homeHarness(t)
	seedHomeItem(hn.store, 1, "once", "each", testEmail)
	for _, bad := range []string{"2026-13", "2026-00", "2026-1", "202-06", "abc", "2026-06-01", "1999-12", "2101-01", "2026-06%0a"} {
		for _, path := range []string{"/api/items/1/month?month=", "/api/calendar?month="} {
			rec := hn.do(req{method: "GET", path: path + bad})
			if rec.Code != 400 {
				t.Errorf("%s%s = %d, want 400", path, bad, rec.Code)
				continue
			}
			wantError(t, rec.Code, rec.Body.String(), "invalid", rec)
			if !strings.Contains(rec.Body.String(), `"field":"month"`) {
				t.Errorf("%s%s body = %s, want field month", path, bad, rec.Body.String())
			}
		}
	}
}

func TestMonthAndCalendarDefaultToTheViewersMonth(t *testing.T) {
	hn := laHarness(t)
	seedHomeItem(hn.store, 1, "once", "each", testEmail)
	for _, path := range []string{"/api/items/1/month", "/api/items/1/month?month=", "/api/calendar", "/api/calendar?month="} {
		out := decodeBody(t, hn.do(req{method: "GET", path: path}))
		if out["month"] != "2026-12" || out["today"] != "2026-12-31" {
			t.Errorf("%s: month = %v today = %v, want 2026-12 / 2026-12-31", path, out["month"], out["today"])
		}
	}
}

func TestEmptyMonthsAreArrays(t *testing.T) {
	hn := homeHarness(t)
	cal := decodeBody(t, hn.do(req{method: "GET", path: "/api/calendar"}))
	if items, ok := cal["items"].([]any); !ok || len(items) != 0 {
		t.Errorf("calendar items = %#v, want []", cal["items"])
	}
	if days, ok := cal["days"].([]any); !ok || len(days) != 0 {
		t.Errorf("calendar days = %#v, want []", cal["days"])
	}
	seedHomeItem(hn.store, 1, "once", "each", testEmail)
	seedHomeLog(hn.store, 1, testEmail, "2026-05-31", 1) // the day before the month
	seedHomeLog(hn.store, 1, testEmail, "2026-07-01", 1) // the day after it
	for _, path := range []string{"/api/items/1/month", "/api/calendar"} {
		out := decodeBody(t, hn.do(req{method: "GET", path: path}))
		if days, ok := out["days"].([]any); !ok || len(days) != 0 {
			t.Errorf("%s days = %#v, want [] (a day outside the month leaked)", path, out["days"])
		}
	}
}

// TestExplicitMonthBoundariesFromFakes sends explicit months through both handlers: the first and last day of the
// month are in, the neighbouring months' days out, a leap February has its 29th.
func TestExplicitMonthBoundariesFromFakes(t *testing.T) {
	hn := homeHarness(t)
	seedHomeItem(hn.store, 1, "once", "each", testEmail)
	for _, day := range []string{"2000-01-31", "2000-02-01", "2000-02-29", "2000-03-01", "2100-12-31", "2100-11-30"} {
		seedHomeLog(hn.store, 1, testEmail, day, 1)
	}
	for _, c := range []struct{ month, want string }{
		{"2000-02", "2000-02-01 2000-02-29"}, {"2000-01", "2000-01-31"}, {"2100-12", "2100-12-31"}, {"2100-11", "2100-11-30"},
	} {
		got := map[string]string{}
		for _, path := range []string{"/api/items/1/month?month=", "/api/calendar?month="} {
			out := decodeBody(t, hn.do(req{method: "GET", path: path + c.month}))
			var days []string
			for _, d := range out["days"].([]any) {
				days = append(days, d.(map[string]any)["day"].(string))
			}
			got[path] = strings.Join(days, " ")
			if out["month"] != c.month {
				t.Errorf("%s%s: month = %v", path, c.month, out["month"])
			}
			if got[path] != c.want {
				t.Errorf("%s%s: days = %q, want %q", path, c.month, got[path], c.want)
			}
		}
	}
}

// TestMonthOfAMemberWhoLeftIs404 reads no logs once the viewer's membership is gone.
func TestMonthOfAMemberWhoLeftIs404(t *testing.T) {
	hn := homeHarness(t)
	seedHomeItem(hn.store, 1, "once", "together", "other@example.test")
	seedHomeLog(hn.store, 1, testEmail, "2026-06-10", 1) // the viewer's old row is still there
	before := hn.store.storeCalls
	rec := hn.do(req{method: "GET", path: "/api/items/1/month"})
	wantError(t, rec.Code, rec.Body.String(), "not_found", rec)
	if rec.Code != 404 || hn.store.storeCalls-before != 1 {
		t.Fatalf("status = %d, store calls = %d, want 404 after only the item read", rec.Code, hn.store.storeCalls-before)
	}
}

func TestMonthUnseenItemIs404AndReadsNoLogs(t *testing.T) {
	hn := homeHarness(t)
	seedHomeItem(hn.store, 1, "once", "together", "other@example.test") // the viewer is not (or no longer) a member
	seedHomeLog(hn.store, 1, "other@example.test", "2026-06-10", 1)
	hn.store.failListItemMonthLogs, hn.store.failListItemMembers = errBoom, errBoom
	for _, path := range []string{"/api/items/1/month", "/api/items/99/month", "/api/items/abc/month", "/api/items/01/month"} {
		rec := hn.do(req{method: "GET", path: path})
		if rec.Code != 404 {
			t.Errorf("%s = %d, want 404", path, rec.Code)
			continue
		}
		wantError(t, rec.Code, rec.Body.String(), "not_found", rec)
	}
}

func TestMonthByIsPresentOnlyWithTwoMembers(t *testing.T) {
	hn := homeHarness(t)
	seedHomeItem(hn.store, 1, "counts", "each", testEmail)
	seedHomeItem(hn.store, 2, "counts", "each", testEmail, "a@example.test")
	for _, id := range []int64{1, 2} {
		seedHomeLog(hn.store, id, testEmail, "2026-06-10", 2)
	}
	one := decodeBody(t, hn.do(req{method: "GET", path: "/api/items/1/month"}))["days"].([]any)[0].(map[string]any)
	if _, has := one["by"]; has {
		t.Errorf("one member: by = %v, want absent", one["by"])
	}
	two := decodeBody(t, hn.do(req{method: "GET", path: "/api/items/2/month"}))["days"].([]any)[0].(map[string]any)
	by, ok := two["by"].([]any)
	if !ok || len(by) != 1 {
		t.Errorf("two members: by = %#v, want one entry", two["by"])
	}
	// A two-member item whose day only the other member logged lists the day with an empty scope for the viewer.
	seedHomeLog(hn.store, 2, "a@example.test", "2026-06-11", 3)
	out := decodeBody(t, hn.do(req{method: "GET", path: "/api/items/2/month"}))["days"].([]any)
	if len(out) != 2 {
		t.Fatalf("days = %v, want 2", out)
	}
	others := out[1].(map[string]any)
	if others["state"] != "none" || others["total"] != float64(0) || others["count"] != float64(0) || others["note"] != nil {
		t.Errorf("others-only day = %v", others)
	}
}

func TestMonthPartialAndDoneStates(t *testing.T) {
	hn := homeHarness(t)
	hn.store.seedItem(db.Item{ID: 1, Name: "n", Emoji: "x", Color: 1, Mode: "counts", TargetKind: "days", TargetValue: pgtype.Int4{Int32: 3, Valid: true},
		DailyGoal: pgtype.Int4{Int32: 3, Valid: true}, SharingMode: "each"})
	hn.store.seedItemMember(db.ItemMember{ItemID: 1, Email: testEmail})
	seedHomeLog(hn.store, 1, testEmail, "2026-06-01", 2)
	seedHomeLog(hn.store, 1, testEmail, "2026-06-02", 3)
	hn.store.seedLog(db.Log{ItemID: 1, Email: testEmail, Day: toPGDate(Day{Year: 2026, Month: 6, Day: 3}), Note: pgtype.Text{String: "hi", Valid: true}})
	days := decodeBody(t, hn.do(req{method: "GET", path: "/api/items/1/month"}))["days"].([]any)
	var got []string
	for _, d := range days {
		m := d.(map[string]any)
		got = append(got, m["day"].(string)+":"+m["state"].(string))
	}
	if strings.Join(got, " ") != "2026-06-01:partial 2026-06-02:done 2026-06-03:none" {
		t.Fatalf("days = %v", got)
	}
	if days[2].(map[string]any)["note"] != "hi" {
		t.Errorf("note-only day = %v", days[2])
	}
}

func TestCalendarOrderAndArchivedFromFakes(t *testing.T) {
	hn := homeHarness(t)
	for i, id := range []int64{1, 2, 3, 4} {
		hn.store.seedItem(db.Item{ID: id, Name: "n", Emoji: "x", Color: 1, Mode: "once", TargetKind: "none", SharingMode: "each"})
		m := db.ItemMember{ItemID: id, Email: testEmail, Position: int64(10 - i)} // positions 10, 9, 8, 7: reverse id order
		if id == 3 {
			m.ArchivedAt = pgtype.Timestamptz{Time: homeNow, Valid: true}
		}
		hn.store.seedItemMember(m)
		seedHomeLog(hn.store, id, testEmail, "2026-06-10", 1)
	}
	out := decodeBody(t, hn.do(req{method: "GET", path: "/api/calendar"}))
	var ids []string
	for _, it := range out["items"].([]any) {
		ids = append(ids, string(rune('0'+int(it.(map[string]any)["id"].(float64)))))
	}
	if strings.Join(ids, "") != "421" {
		t.Fatalf("items = %v, want position order 4 2 1 without the archived 3", ids)
	}
	dayIDs := out["days"].([]any)[0].(map[string]any)["items"].([]any)
	if len(dayIDs) != 3 || dayIDs[0] != float64(4) || dayIDs[1] != float64(2) || dayIDs[2] != float64(1) {
		t.Fatalf("day ids = %v, want [4 2 1]", dayIDs)
	}
}

func TestCalendarStoreCallsDoNotGrowWithItems(t *testing.T) {
	calls := func(n int) int {
		hn := homeHarness(t)
		for id := int64(1); id <= int64(n); id++ {
			seedHomeItem(hn.store, id, "once", "each", testEmail)
			seedHomeLog(hn.store, id, testEmail, "2026-06-10", 1)
		}
		before := hn.store.storeCalls
		decodeBody(t, hn.do(req{method: "GET", path: "/api/calendar"}))
		return hn.store.storeCalls - before
	}
	if one, many := calls(1), calls(6); one != many || one != 2 {
		t.Fatalf("store calls = %d for 1 item, %d for 6 items, want 2 for both", one, many)
	}
}

func TestMonthAndCalendarStoreFailuresAre500(t *testing.T) {
	type tc struct {
		path string
		set  func(*fakeStore)
	}
	cases := map[string]tc{
		"month get settings":    {"/api/items/1/month", func(s *fakeStore) { s.failGetUserSettings = errBoom }},
		"month get viewer item": {"/api/items/1/month", func(s *fakeStore) { s.failGetViewerItem = errBoom }},
		"month list members":    {"/api/items/1/month", func(s *fakeStore) { s.failListItemMembers = errBoom }},
		"month logs":            {"/api/items/1/month", func(s *fakeStore) { s.failListItemMonthLogs = errBoom }},
		"month bad zone":        {"/api/items/1/month", func(s *fakeStore) { s.seedUserSettings(badZoneSettings()) }},
		"cal get settings":      {"/api/calendar", func(s *fakeStore) { s.failGetUserSettings = errBoom }},
		"cal list items":        {"/api/calendar", func(s *fakeStore) { s.failListViewerItems = errBoom }},
		"cal days":              {"/api/calendar", func(s *fakeStore) { s.failListViewerCalendarDays = errBoom }},
		"cal bad zone":          {"/api/calendar", func(s *fakeStore) { s.seedUserSettings(badZoneSettings()) }},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			hn := homeHarness(t)
			seedHomeItem(hn.store, 1, "once", "each", testEmail)
			seedHomeLog(hn.store, 1, testEmail, "2026-06-10", 1)
			c.set(hn.store)
			rec := hn.do(req{method: "GET", path: c.path})
			wantError(t, rec.Code, rec.Body.String(), "internal", rec)
			if rec.Code != 500 {
				t.Fatalf("status = %d, want 500", rec.Code)
			}
		})
	}
}
