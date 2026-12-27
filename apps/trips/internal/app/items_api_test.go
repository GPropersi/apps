package app

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"unicode/utf16"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// ---- helpers ---------------------------------------------------------------------------------------------------------------

func itemsURL(tripID int64) string { return tripURL(tripID) + "/items" }

func itemURL(tripID, itemID int64) string { return fmt.Sprintf("%s/items/%d", tripURL(tripID), itemID) }

// seedTripDates seeds an active (or other status) trip with all five personas and the given dates and zone.
func seedTripDates(st *fakeStore, status, start, end, zone string) int64 {
	id := st.seedTrip(db.Trip{Name: "Long", StartDate: dateOf(start), EndDate: dateOf(end), TimeZone: zone, Status: status, Version: 1})
	st.seedTripMember(id, pOwner, "owner")
	st.seedTripMember(id, pEditor, "editor")
	st.seedTripMember(id, pViewer, "viewer")
	st.seedTripMember(id, pOdd, "admin")
	return id
}

// seedLong is a ten-day trip, long enough for the travel cases.
func seedLong(st *fakeStore) int64 {
	return seedTripDates(st, "active", "2027-03-01", "2027-03-10", "Europe/Lisbon")
}

// seedDST is a trip that contains both 2027 US transition dates (2027-03-14 and 2027-11-07).
func seedDST(st *fakeStore) int64 {
	return seedTripDates(st, "active", "2027-03-01", "2027-12-01", "Europe/Lisbon")
}

// seedFood stores a plain food item with no time.
func seedFood(st *fakeStore, tripID int64, title, start string, version int64) int64 {
	return st.seedItem(db.Item{TripID: tripID, Type: "food", Title: title, StartDate: dateOf(start), TimeZone: "UTC", Version: version})
}

const itemGoodBody = `{"type":"food","title":"Dinner","start_date":"2027-01-02","version":1}`

type itemResp struct {
	Item itemOut `json:"item"`
}

type itemsResp struct {
	Items []itemOut `json:"items"`
}

type itemConflictResp struct {
	Error   string  `json:"error"`
	Current itemOut `json:"current"`
}

var del = new(int) // sentinel: remove the key from a body

func food() map[string]any {
	return map[string]any{"type": "food", "title": "Dinner", "start_date": "2027-03-02"}
}

func stay() map[string]any {
	return map[string]any{"type": "stay", "title": "Hotel", "start_date": "2027-03-02", "end_date": "2027-03-04"}
}

func travel() map[string]any {
	return map[string]any{"type": "travel", "title": "Flight", "start_date": "2027-03-02", "start_time": "22:00",
		"time_zone": "America/New_York", "end_date": "2027-03-03", "end_time": "09:40", "end_time_zone": "Europe/Lisbon"}
}

// body renders base with the key/value overrides applied (a value of del removes the key).
func body(base map[string]any, over ...any) string {
	m := map[string]any{}
	for k, v := range base {
		m[k] = v
	}
	for i := 0; i < len(over); i += 2 {
		k := over[i].(string)
		if over[i+1] == del {
			delete(m, k)
		} else {
			m[k] = over[i+1]
		}
	}
	b, err := json.Marshal(m)
	if err != nil {
		panic(err)
	}
	return string(b)
}

func listItems(t *testing.T, hn *harness, who string, tripID int64) []itemOut {
	t.Helper()
	rec := hn.as(who, req{method: "GET", path: itemsURL(tripID)})
	if rec.Code != 200 {
		t.Fatalf("list items = %d %q", rec.Code, rec.Body.String())
	}
	var got itemsResp
	decode(t, rec.Body.String(), &got)
	return got.Items
}

func createItem(t *testing.T, hn *harness, tripID int64, b string) itemOut {
	t.Helper()
	rec := hn.as(pEditor, req{method: "POST", path: itemsURL(tripID), body: b})
	if rec.Code != 201 {
		t.Fatalf("create %s = %d %q", b, rec.Code, rec.Body.String())
	}
	var got itemResp
	decode(t, rec.Body.String(), &got)
	return got.Item
}

func storedItem(t *testing.T, st *fakeStore, id int64) db.Item {
	t.Helper()
	for _, r := range st.itemRows() {
		if r.ID == id {
			return r
		}
	}
	t.Fatalf("item %d is not stored", id)
	return db.Item{}
}

func mustJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(b)
}

// ---- round trip, reads -----------------------------------------------------------------------------------------------------

func TestItemRoundTripForEveryType(t *testing.T) {
	for _, typ := range []string{"travel", "stay", "food", "activity", "rest", "explore", "custom"} {
		hn := newHarness(t)
		id := seedLong(hn.store)
		b := food()
		b["type"] = typ
		b["start_time"] = "09:30"
		b["end_time"] = "11:00"
		b["address"] = "1 Main St"
		switch typ {
		case "travel":
			b["end_time_zone"] = "Europe/Paris"
		case "stay":
			b["end_date"] = "2027-03-04"
		case "custom":
			b["custom_type_id"] = seedType(hn.store, id, "Spa", 1)
		}
		rec := hn.as(pOwner, req{method: "POST", path: itemsURL(id), body: mustJSON(b)})
		if rec.Code != 201 {
			t.Fatalf("%s create = %d %q", typ, rec.Code, rec.Body.String())
		}
		var created itemResp
		decode(t, rec.Body.String(), &created)
		c := created.Item
		if c.Type != typ || c.Version != 1 || c.ID == 0 || c.UpdatedAt == "" || c.Title != "Dinner" || c.TimeZone != "Europe/Lisbon" ||
			c.Address != "1 Main St" || c.Notes != "" || c.StartTime == nil || *c.StartTime != "09:30" {
			t.Fatalf("%s created = %+v", typ, c)
		}
		if (typ == "custom") != (c.CustomTypeID != nil) {
			t.Fatalf("%s custom_type_id = %v", typ, c.CustomTypeID)
		}
		b["title"] = "Changed"
		b["version"] = 1
		rec = hn.as(pEditor, req{method: "PUT", path: itemURL(id, c.ID), body: mustJSON(b)})
		if rec.Code != 200 {
			t.Fatalf("%s update = %d %q", typ, rec.Code, rec.Body.String())
		}
		var updated itemResp
		decode(t, rec.Body.String(), &updated)
		if updated.Item.Version != 2 || updated.Item.Title != "Changed" || updated.Item.ID != c.ID {
			t.Fatalf("%s updated = %+v", typ, updated.Item)
		}
		if got, want := mustJSON(itemJSON(storedItem(t, hn.store, c.ID))), mustJSON(updated.Item); got != want {
			t.Fatalf("%s stored %s, response %s", typ, got, want)
		}
		if got := listItems(t, hn, pViewer, id); len(got) != 1 || mustJSON(got[0]) != mustJSON(updated.Item) {
			t.Fatalf("%s list = %+v", typ, got)
		}
		rec = hn.as(pOwner, req{method: "DELETE", path: itemURL(id, c.ID), body: `{"version":2}`})
		if rec.Code != 204 || rec.Body.Len() != 0 {
			t.Fatalf("%s delete = %d %q", typ, rec.Code, rec.Body.String())
		}
		if len(hn.store.itemRows()) != 0 {
			t.Fatalf("%s delete left rows", typ)
		}
	}
}

func TestItemClientIDIsIgnored(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	got := createItem(t, hn, id, body(food(), "id", 999, "version", 7, "unknown", true))
	if got.ID == 999 || got.Version != 1 {
		t.Fatalf("created = %+v", got)
	}
}

func TestItemReads(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	draft := seedTripDates(hn.store, "draft", "2027-03-01", "2027-03-10", "UTC")
	empty := seedLong(hn.store)
	seedFood(hn.store, id, "Mine", "2027-03-02", 1)
	seedFood(hn.store, draft, "Hidden", "2027-03-02", 1)
	for _, who := range []string{pOwner, pEditor, pViewer} {
		if got := listItems(t, hn, who, id); len(got) != 1 {
			t.Errorf("%s list = %+v", who, got)
		}
	}
	rec := hn.as(pViewer, req{method: "GET", path: itemsURL(empty)})
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"items":[]}` {
		t.Errorf("empty list = %d %q", rec.Code, rec.Body.String())
	}
	wantCode(t, "stranger", hn.as(pStranger, req{method: "GET", path: itemsURL(id)}), 404, "trip_not_found")
	wantCode(t, "missing", hn.as(pOwner, req{method: "GET", path: itemsURL(id + 100)}), 404, "trip_not_found")
	wantCode(t, "draft editor", hn.as(pEditor, req{method: "GET", path: itemsURL(draft)}), 404, "trip_not_found")
	if got := listItems(t, hn, pOwner, draft); len(got) != 1 || got[0].Title != "Hidden" {
		t.Errorf("draft owner list = %+v", got)
	}
}

func TestItemListOrder(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	mk := func(title, date, clock string) {
		it := db.Item{TripID: id, Type: "food", Title: title, StartDate: dateOf(date), TimeZone: "UTC"}
		if clock != "" {
			c, _ := parseClock(clock)
			it.StartTime = c
		}
		hn.store.seedItem(it)
	}
	mk("c: day 3 timed", "2027-03-03", "08:00")
	mk("a: day 2 untimed first id", "2027-03-02", "")
	mk("d: day 2 timed late", "2027-03-02", "20:00")
	mk("b: day 2 untimed second id", "2027-03-02", "")
	mk("e: day 2 timed early", "2027-03-02", "07:00")
	mk("f: day 2 timed early tie, higher id", "2027-03-02", "07:00")
	var titles []string
	for _, it := range listItems(t, hn, pViewer, id) {
		titles = append(titles, it.Title[:1])
	}
	if got, want := strings.Join(titles, ""), "efdabc"; got != want {
		t.Fatalf("order = %q, want %q", got, want)
	}
}

// ---- validation ------------------------------------------------------------------------------------------------------------

func TestItemValidationPrecedence(t *testing.T) {
	long := func(n int, r string) string { return strings.Repeat(r, n) }
	type row struct {
		name string
		base map[string]any
		over []any
		code string
	}
	rows := []row{
		{"unknown type", food(), []any{"type", "nope"}, "invalid_type"},
		{"null type", food(), []any{"type", nil}, "invalid_type"},
		{"absent type", food(), []any{"type", del}, "invalid_type"},
		{"custom without id", food(), []any{"type", "custom"}, "invalid_type"},
		{"custom with a string id", food(), []any{"type", "custom", "custom_type_id", "x"}, "invalid_type"},
		{"custom with id zero", food(), []any{"type", "custom", "custom_type_id", 0}, "invalid_type"},
		{"built-in with an id", food(), []any{"custom_type_id", 3}, "invalid_type"},
		{"unknown custom type", food(), []any{"type", "custom", "custom_type_id", 999}, "invalid_type"},
		{"unknown custom type before the date rule", food(), []any{"type", "custom", "custom_type_id", 999, "start_date", "2030-01-01"}, "invalid_type"},
		{"bad title beats an unknown custom type", food(), []any{"type", "custom", "custom_type_id", 999, "title", ""}, "invalid_title"},
		{"empty title", food(), []any{"title", ""}, "invalid_title"},
		{"blank title", food(), []any{"title", "   "}, "invalid_title"},
		{"121 runes", food(), []any{"title", long(121, "é")}, "invalid_title"},
		{"NUL title", food(), []any{"title", "a\u0000b"}, "invalid_title"},
		{"null title", food(), []any{"title", nil}, "invalid_title"},
		{"absent start", food(), []any{"start_date", del}, "invalid_date"},
		{"null start", food(), []any{"start_date", nil}, "invalid_date"},
		{"short date", food(), []any{"start_date", "2027-3-2"}, "invalid_date"},
		{"slash date", food(), []any{"start_date", "2027/03/02"}, "invalid_date"},
		{"number date", food(), []any{"start_date", 20270302}, "invalid_date"},
		{"bad end date", food(), []any{"end_date", "bad"}, "invalid_date"},
		{"number end date", food(), []any{"end_date", 5}, "invalid_date"},
		{"short time", food(), []any{"start_time", "9:30"}, "invalid_time"},
		{"seconds", food(), []any{"start_time", "09:30:00"}, "invalid_time"},
		{"24:00", food(), []any{"start_time", "24:00"}, "invalid_time"},
		{"minute 60", food(), []any{"start_time", "12:60"}, "invalid_time"},
		{"number time", food(), []any{"start_time", 930}, "invalid_time"},
		{"bad end time", food(), []any{"start_time", "09:00", "end_time", "x"}, "invalid_time"},
		{"end time alone on food", food(), []any{"end_time", "10:00"}, "invalid_time"},
		{"end time alone on travel", travel(), []any{"start_time", del}, "invalid_time"},
		{"slot not allowed", food(), []any{"slot", "night"}, "invalid_slot"},
		{"empty slot", food(), []any{"slot", ""}, "invalid_slot"},
		{"slot with start time", food(), []any{"slot", "morning", "start_time", "09:00"}, "invalid_slot"},
		{"slot with end time", food(), []any{"slot", "morning", "start_time", "09:00", "end_time", "10:00"}, "invalid_slot"},
		{"slot with end time only on food", food(), []any{"slot", "morning", "end_time", "10:00"}, "invalid_slot"},
		{"slot on a stay", stay(), []any{"slot", "morning"}, "invalid_slot"},
		{"slot with end time only on a stay", stay(), []any{"slot", "morning", "end_time", "10:00"}, "invalid_slot"},
		{"slot on travel", travel(), []any{"slot", "morning", "start_time", del, "end_time", del}, "invalid_slot"},
		{"unknown zone", food(), []any{"time_zone", "Nope/Zone"}, "invalid_zone"},
		{"empty zone", food(), []any{"time_zone", ""}, "invalid_zone"},
		{"Local zone", food(), []any{"time_zone", "Local"}, "invalid_zone"},
		{"number zone", food(), []any{"time_zone", 5}, "invalid_zone"},
		{"end zone on food", food(), []any{"end_time_zone", "UTC"}, "invalid_zone"},
		{"unknown end zone", travel(), []any{"end_time_zone", "Nope/Zone"}, "invalid_zone"},
		{"end before start date", food(), []any{"end_date", "2027-03-01"}, "invalid_range"},
		{"stay without end", stay(), []any{"end_date", del}, "invalid_range"},
		{"stay of no night", stay(), []any{"end_date", "2027-03-02"}, "invalid_range"},
		{"equal times on one day", food(), []any{"start_time", "10:00", "end_time", "10:00"}, "invalid_range"},
		{"end time before start on one day", food(), []any{"start_time", "10:00", "end_time", "09:00"}, "invalid_range"},
		{"arrival before departure", travel(), []any{"end_time", "01:00"}, "invalid_range"},
		{"travel ends before it starts", travel(), []any{"end_date", "2027-03-01"}, "invalid_range"},
		{"javascript link", food(), []any{"link", "javascript:alert(1)"}, "invalid_link"},
		{"bare host link", food(), []any{"link", "example.com"}, "invalid_link"},
		{"no host link", food(), []any{"link", "https://"}, "invalid_link"},
		{"ftp link", food(), []any{"link", "ftp://x.y/z"}, "invalid_link"},
		{"long link", food(), []any{"link", "https://e.co/" + long(2000, "a")}, "invalid_link"},
		{"number link", food(), []any{"link", 5}, "invalid_link"},
		{"long confirmation", food(), []any{"confirmation_number", long(101, "é")}, "invalid_detail"},
		{"long address", food(), []any{"address", long(301, "é")}, "invalid_detail"},
		{"long cost", food(), []any{"cost", long(51, "é")}, "invalid_detail"},
		{"long notes", food(), []any{"notes", long(2001, "é")}, "invalid_detail"},
		{"NUL notes", food(), []any{"notes", "a\u0000"}, "invalid_detail"},
		{"number cost", food(), []any{"cost", 5}, "invalid_detail"},
		{"type before title", food(), []any{"type", "nope", "title", ""}, "invalid_type"},
		{"title before date", food(), []any{"title", "", "start_date", "bad"}, "invalid_title"},
		{"date before time", food(), []any{"start_date", "bad", "start_time", "99:99"}, "invalid_date"},
		{"time before slot", food(), []any{"start_time", "99:99", "slot", "night"}, "invalid_time"},
		{"slot before zone", food(), []any{"slot", "night", "time_zone", "Nope/Zone"}, "invalid_slot"},
		{"zone before range", food(), []any{"time_zone", "Nope/Zone", "end_date", "2027-03-01"}, "invalid_zone"},
		{"range before link", food(), []any{"end_date", "2027-03-01", "link", "javascript:x"}, "invalid_range"},
		{"link before detail", food(), []any{"link", "javascript:x", "notes", long(2001, "é")}, "invalid_link"},
	}
	hn := newHarness(t)
	id := seedLong(hn.store)
	tid := seedFood(hn.store, id, "Existing", "2027-03-02", 1)
	before := snapshot(hn.store)
	for _, r := range rows {
		wantCode(t, "POST "+r.name, hn.as(pOwner, req{method: "POST", path: itemsURL(id), body: body(r.base, r.over...)}), 400, r.code)
		over := append(append([]any{}, r.over...), "version", 1)
		wantCode(t, "PUT "+r.name, hn.as(pOwner, req{method: "PUT", path: itemURL(id, tid), body: body(r.base, over...)}), 400, r.code)
	}
	if snapshot(hn.store) != before {
		t.Error("a refused write changed rows")
	}
	for _, v := range []any{del, nil, 0, -1, "1", 1.5} {
		wantCode(t, fmt.Sprintf("version %v", v), hn.as(pOwner, req{method: "PUT", path: itemURL(id, tid), body: body(food(), "version", v)}),
			400, "invalid_version")
	}
	wantCode(t, "detail before version", hn.as(pOwner, req{method: "PUT", path: itemURL(id, tid),
		body: body(food(), "notes", long(2001, "é"))}), 400, "invalid_detail")
	for _, b := range []string{``, `null`, `[]`, `"x"`, `{`} {
		wantCode(t, "body "+b, hn.as(pOwner, req{method: "POST", path: itemsURL(id), body: b}), 400, "invalid_body")
	}
}

func TestItemDeleteValidation(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	tid := seedFood(hn.store, id, "Existing", "2027-03-02", 1)
	before := snapshot(hn.store)
	for _, v := range []string{`null`, `0`, `-1`, `"1"`, `1.5`} {
		wantCode(t, "delete version "+v, hn.as(pOwner, req{method: "DELETE", path: itemURL(id, tid), body: `{"version":` + v + `}`}), 400, "invalid_version")
	}
	wantCode(t, "delete without version", hn.as(pOwner, req{method: "DELETE", path: itemURL(id, tid), body: `{}`}), 400, "invalid_version")
	for _, b := range []string{`[]`, `"x"`, `{`} {
		wantCode(t, "delete body "+b, hn.as(pOwner, req{method: "DELETE", path: itemURL(id, tid), body: b}), 400, "invalid_body")
	}
	if snapshot(hn.store) != before {
		t.Error("a refused delete changed rows")
	}
}

func TestItemTravelEqualInstantIsInvalidRange(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	b := body(travel(), "end_date", "2027-03-02", "end_time", "22:00", "end_time_zone", "America/New_York")
	wantCode(t, "arrival equals departure", hn.as(pOwner, req{method: "POST", path: itemsURL(id), body: b}), 400, "invalid_range")
}

func TestItemInvalidBodyBeatsGone(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	wantCode(t, "invalid title on a missing item", hn.as(pOwner, req{method: "PUT", path: itemURL(id, 9999), body: body(food(), "title", "", "version", 1)}), 400, "invalid_title")
	wantCode(t, "unknown type on a missing item", hn.as(pOwner, req{method: "PUT", path: itemURL(id, 9999),
		body: body(food(), "type", "custom", "custom_type_id", 999, "version", 1)}), 400, "invalid_type")
}

func TestItemShapes(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	ok := func(name string, b string) {
		t.Helper()
		if rec := hn.as(pOwner, req{method: "POST", path: itemsURL(id), body: b}); rec.Code != 201 {
			t.Errorf("%s = %d %q, want 201", name, rec.Code, rec.Body.String())
		}
	}
	ok("travel across zones", body(travel()))
	ok("travel without end zone", body(travel(), "end_time_zone", del, "time_zone", "Europe/Lisbon", "end_time", "23:00", "end_date", "2027-03-02"))
	ok("travel without times", body(travel(), "start_time", del, "end_time", del))
	ok("stay with check-in only", body(stay(), "start_time", "15:00"))
	ok("stay with check-out only", body(stay(), "end_time", "11:00"))
	ok("stay with both", body(stay(), "start_time", "15:00", "end_time", "11:00"))
	ok("slot alone", body(food(), "slot", "evening"))
	ok("end on a later date, earlier clock", body(food(), "start_time", "22:00", "end_date", "2027-03-03", "end_time", "01:00"))
	ok("end date only", body(food(), "end_date", "2027-03-02"))
	wantCode(t, "arrival before departure", hn.as(pOwner, req{method: "POST", path: itemsURL(id),
		body: body(travel(), "end_time", "01:00")}), 400, "invalid_range")
	// The stored shapes.
	rows := hn.store.itemRows()
	if tr := rows[0]; tr.EndTimeZone.String != "Europe/Lisbon" || tr.TimeZone != "America/New_York" {
		t.Errorf("travel stored %+v", tr)
	}
	if tr := rows[1]; tr.EndTimeZone.String != "Europe/Lisbon" {
		t.Errorf("travel with no end zone stored %+v", tr)
	}
	if f := rows[6]; f.Slot.String != "evening" || f.StartTime.Valid {
		t.Errorf("slot item stored %+v", f)
	}
}

func TestItemDSTRows(t *testing.T) {
	hn := newHarness(t)
	id := seedDST(hn.store)
	flight := func(date, depart, arrive string) string {
		return body(travel(), "start_date", date, "start_time", depart, "end_date", date, "end_time", arrive)
	}
	for _, c := range []struct {
		name, date, depart, arrive string
		want                       int
	}{
		{"spring-forward gap, late arrival", "2027-03-14", "02:30", "08:30", 201},
		{"spring-forward gap, early arrival", "2027-03-14", "02:30", "06:00", 400},
		{"fall-back hour, late arrival", "2027-11-07", "01:30", "07:30", 201},
		{"fall-back hour, early arrival", "2027-11-07", "01:30", "05:00", 400},
	} {
		rec := hn.as(pOwner, req{method: "POST", path: itemsURL(id), body: flight(c.date, c.depart, c.arrive)})
		if rec.Code != c.want {
			t.Errorf("%s = %d %q, want %d", c.name, rec.Code, rec.Body.String(), c.want)
		}
		if c.want == 400 {
			wantCode(t, c.name, rec, 400, "invalid_range")
		}
	}
}

// ---- zones and nulls -------------------------------------------------------------------------------------------------------

func TestItemTimeZoneDefaultsAndKeeps(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	created := createItem(t, hn, id, body(food()))
	if created.TimeZone != "Europe/Lisbon" || storedItem(t, hn.store, created.ID).TimeZone != "Europe/Lisbon" {
		t.Fatalf("default zone = %q", created.TimeZone)
	}
	tokyo := hn.store.seedItem(db.Item{TripID: id, Type: "food", Title: "Ramen", StartDate: dateOf("2027-03-02"), TimeZone: "Asia/Tokyo", Version: 1})
	// The trip's zone changes; the item keeps its own, absent or null.
	rec := hn.as(pOwner, req{method: "PUT", path: tripURL(id),
		body: `{"name":"Long","start_date":"2027-03-01","end_date":"2027-03-10","time_zone":"America/Denver","version":1}`})
	if rec.Code != 200 {
		t.Fatalf("trip zone change = %d %q", rec.Code, rec.Body.String())
	}
	for i, tz := range []any{del, nil} {
		rec := hn.as(pOwner, req{method: "PUT", path: itemURL(id, tokyo), body: body(food(), "title", fmt.Sprintf("Ramen %d", i), "time_zone", tz, "version", i+1)})
		if rec.Code != 200 {
			t.Fatalf("update %d = %d %q", i, rec.Code, rec.Body.String())
		}
		if got := storedItem(t, hn.store, tokyo).TimeZone; got != "Asia/Tokyo" {
			t.Fatalf("update %d changed the zone to %q", i, got)
		}
	}
	// A new item takes the trip's current zone.
	if got := createItem(t, hn, id, body(food())); got.TimeZone != "America/Denver" {
		t.Errorf("new item zone = %q", got.TimeZone)
	}
	// A present zone is applied on update.
	rec = hn.as(pOwner, req{method: "PUT", path: itemURL(id, tokyo), body: body(food(), "time_zone", "UTC", "version", 3)})
	if rec.Code != 200 || storedItem(t, hn.store, tokyo).TimeZone != "UTC" {
		t.Errorf("explicit zone = %d %q", rec.Code, rec.Body.String())
	}
}

func TestItemTravelUpdateRezonesTheArrival(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	for _, ez := range []any{del, nil} {
		flight := hn.store.seedItem(db.Item{TripID: id, Type: "travel", Title: "Flight", StartDate: dateOf("2027-03-02"), TimeZone: "America/New_York",
			EndTimeZone: pgtype.Text{String: "Europe/Lisbon", Valid: true}, Version: 1})
		rec := hn.as(pOwner, req{method: "PUT", path: itemURL(id, flight),
			body: body(travel(), "time_zone", del, "end_time_zone", ez, "start_time", "10:00", "end_date", del, "end_time", "12:00", "version", 1)})
		if rec.Code != 200 {
			t.Fatalf("update = %d %q", rec.Code, rec.Body.String())
		}
		got := storedItem(t, hn.store, flight)
		if got.EndTimeZone.String != "America/New_York" || got.TimeZone != "America/New_York" {
			t.Fatalf("stored zones %q -> %q", got.TimeZone, got.EndTimeZone.String)
		}
	}
}

func TestItemGetBodyRoundTripsAsPut(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	tid := seedType(hn.store, id, "Spa", 1)
	for _, b := range []map[string]any{food(), travel(), stay(), {"type": "custom", "custom_type_id": tid, "title": "Soak", "start_date": "2027-03-02"}} {
		created := createItem(t, hn, id, body(b))
		var again itemOut
		for _, it := range listItems(t, hn, pViewer, id) {
			if it.ID == created.ID {
				again = it
			}
		}
		if again.ID == 0 {
			t.Fatalf("created item %d is not in the list", created.ID)
		}
		// The GET body, nulls and all, goes straight back as a PUT.
		rec := hn.as(pEditor, req{method: "PUT", path: itemURL(id, created.ID), body: mustJSON(again)})
		if rec.Code != 200 {
			t.Fatalf("%s round trip = %d %q (body %s)", created.Type, rec.Code, rec.Body.String(), mustJSON(again))
		}
		want := again
		want.Version++
		var got itemResp
		decode(t, rec.Body.String(), &got)
		got.Item.UpdatedAt, want.UpdatedAt = "", ""
		if mustJSON(got.Item) != mustJSON(want) {
			t.Errorf("%s round trip stored %s, want %s", created.Type, mustJSON(got.Item), mustJSON(want))
		}
	}
	// A null on a required field is that field's own code, never invalid_body.
	it := createItem(t, hn, id, body(food()))
	for _, c := range []struct{ key, code string }{{"type", "invalid_type"}, {"title", "invalid_title"}, {"start_date", "invalid_date"}} {
		wantCode(t, "null "+c.key, hn.as(pOwner, req{method: "PUT", path: itemURL(id, it.ID), body: body(food(), c.key, nil, "version", 1)}), 400, c.code)
	}
}

// ---- roles, ids, rules -----------------------------------------------------------------------------------------------------

func TestItemWriteRolesAndIDs(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	iid := seedFood(hn.store, id, "Dinner", "2027-03-02", 1)
	before := snapshot(hn.store)
	good := body(food(), "version", 1)
	for _, b := range []string{good, `{}`, `{"type":"nope"}`} {
		for _, c := range []struct{ method, path string }{{"POST", itemsURL(id)}, {"PUT", itemURL(id, iid)}, {"DELETE", itemURL(id, iid)}} {
			wantCode(t, "viewer "+c.method+" "+b, hn.as(pViewer, req{method: c.method, path: c.path, body: b}), 403, "role_denied")
			wantCode(t, "stranger "+c.method+" "+b, hn.as(pStranger, req{method: c.method, path: c.path, body: b}), 404, "trip_not_found")
			wantCode(t, "odd role "+c.method+" "+b, hn.as(pOdd, req{method: c.method, path: c.path, body: b}), 403, "role_denied")
		}
	}
	// A body that is not an object is invalid_body whatever the role.
	wantCode(t, "viewer bad body", hn.as(pViewer, req{method: "POST", path: itemsURL(id), body: `[]`}), 400, "invalid_body")
	// A malformed record id answers 410 before the role is looked at.
	for _, p := range []string{itemsURL(id) + "/01", itemsURL(id) + "/0", itemsURL(id) + "/abc", itemsURL(id) + "/%2B1"} {
		wantCode(t, "viewer PUT "+p, hn.as(pViewer, req{method: "PUT", path: p, body: good}), 410, "item_gone")
		wantCode(t, "viewer DELETE "+p, hn.as(pViewer, req{method: "DELETE", path: p, body: `{"version":1}`}), 410, "item_gone")
	}
	if snapshot(hn.store) != before {
		t.Error("a refused write changed rows")
	}
}

func TestItemDraftWrites(t *testing.T) {
	hn := newHarness(t)
	draft := seedTripDates(hn.store, "draft", "2027-03-01", "2027-03-10", "UTC")
	rec := hn.as(pOwner, req{method: "POST", path: itemsURL(draft), body: body(food())})
	if rec.Code != 201 {
		t.Fatalf("owner create on a draft = %d %q", rec.Code, rec.Body.String())
	}
	var got itemResp
	decode(t, rec.Body.String(), &got)
	for _, who := range []string{pEditor, pViewer, pStranger} {
		wantCode(t, who+" create", hn.as(who, req{method: "POST", path: itemsURL(draft), body: body(food())}), 404, "trip_not_found")
		wantCode(t, who+" update", hn.as(who, req{method: "PUT", path: itemURL(draft, got.Item.ID), body: body(food(), "version", 1)}), 404, "trip_not_found")
		wantCode(t, who+" delete", hn.as(who, req{method: "DELETE", path: itemURL(draft, got.Item.ID), body: `{"version":1}`}), 404, "trip_not_found")
	}
	if rec := hn.as(pOwner, req{method: "DELETE", path: itemURL(draft, got.Item.ID), body: `{"version":1}`}); rec.Code != 204 {
		t.Errorf("owner delete on a draft = %d", rec.Code)
	}
}

func TestItemOutsideTripDates(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	for _, c := range []struct {
		name string
		over []any
	}{
		{"start before", []any{"start_date", "2027-02-28"}},
		{"start after", []any{"start_date", "2027-03-11"}},
		{"end after", []any{"end_date", "2027-03-11"}},
		{"stay end after", []any{"type", "stay", "start_date", "2027-03-09", "end_date", "2027-03-11"}},
	} {
		wantCode(t, "create "+c.name, hn.as(pOwner, req{method: "POST", path: itemsURL(id), body: body(food(), c.over...)}), 400, "outside_trip_dates")
	}
	// The edges are inside.
	createItem(t, hn, id, body(food(), "start_date", "2027-03-01"))
	createItem(t, hn, id, body(food(), "start_date", "2027-03-10"))
	createItem(t, hn, id, body(food(), "start_date", "2027-03-01", "end_date", "2027-03-10"))
	// Rule refusals come after the record load and the version compare.
	iid := seedFood(hn.store, id, "Dinner", "2027-03-02", 3)
	wantCode(t, "stale", hn.as(pOwner, req{method: "PUT", path: itemURL(id, iid), body: body(food(), "start_date", "2030-01-01", "version", 1)}), 409, "version_conflict")
	wantCode(t, "current", hn.as(pOwner, req{method: "PUT", path: itemURL(id, iid), body: body(food(), "start_date", "2030-01-01", "version", 3)}), 400, "outside_trip_dates")
	if rec := hn.as(pOwner, req{method: "DELETE", path: itemURL(id, iid), body: `{"version":3}`}); rec.Code != 204 {
		t.Fatalf("delete = %d", rec.Code)
	}
	wantCode(t, "deleted", hn.as(pOwner, req{method: "PUT", path: itemURL(id, iid), body: body(food(), "start_date", "2030-01-01", "version", 3)}), 410, "item_gone")
}

func TestItemOverlapIsAccepted(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	a := createItem(t, hn, id, body(food(), "start_time", "19:00", "end_time", "21:00"))
	b := createItem(t, hn, id, body(food(), "start_time", "19:00", "end_time", "21:00"))
	if a.ID == b.ID || len(listItems(t, hn, pOwner, id)) != 2 {
		t.Fatalf("overlap refused: %+v %+v", a, b)
	}
}

func TestItemForeignCustomTypeIsInvalidType(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	other := seedLong(hn.store)
	foreign := seedType(hn.store, other, "Theirs", 1)
	mine := seedType(hn.store, id, "Mine", 1)
	b := map[string]any{"type": "custom", "title": "Soak", "start_date": "2027-03-02"}
	wantCode(t, "foreign type", hn.as(pOwner, req{method: "POST", path: itemsURL(id), body: body(b, "custom_type_id", foreign)}), 400, "invalid_type")
	got := createItem(t, hn, id, body(b, "custom_type_id", mine))
	wantCode(t, "foreign type on update", hn.as(pOwner, req{method: "PUT", path: itemURL(id, got.ID), body: body(b, "custom_type_id", foreign, "version", 1)}), 400, "invalid_type")
}

func TestItemStaleWriteIsA409WithTheCurrentItem(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	id := seedLong(hn.store)
	iid := seedFood(hn.store, id, "SecretTitleQ", "2027-03-02", 3)
	before := snapshot(hn.store)
	for _, c := range []struct{ method, body string }{
		{"PUT", body(food(), "title", "ZzNewTitleQ", "version", 2)},
		{"PUT", body(food(), "title", "ZzNewTitleQ", "version", 4)},
		{"DELETE", `{"version":2}`},
	} {
		rec := hn.as(pEditor, req{method: c.method, path: itemURL(id, iid), body: c.body})
		if rec.Code != 409 {
			t.Fatalf("%s %s = %d %q", c.method, c.body, rec.Code, rec.Body.String())
		}
		var got itemConflictResp
		decode(t, rec.Body.String(), &got)
		if got.Error != "version_conflict" || got.Current.Version != 3 || got.Current.ID != iid || got.Current.Title != "SecretTitleQ" {
			t.Errorf("%s conflict body = %q", c.method, rec.Body.String())
		}
	}
	if snapshot(hn.store) != before {
		t.Error("a stale write changed rows")
	}
	logs := hn.logs.String()
	if !strings.Contains(logs, "item version conflict") || !strings.Contains(logs, "expected=2") || !strings.Contains(logs, "current=3") {
		t.Errorf("conflict not logged with versions: %q", logs)
	}
	for _, leak := range []string{"SecretTitleQ", "ZzNewTitleQ", pEditor} {
		if strings.Contains(logs, leak) {
			t.Errorf("log leaks %q: %q", leak, logs)
		}
	}
}

func TestItemGoneIs410(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	other := seedLong(hn.store)
	foreign := seedFood(hn.store, other, "Theirs", "2027-03-02", 1)
	gone := seedFood(hn.store, id, "Short lived", "2027-03-02", 1)
	if rec := hn.as(pOwner, req{method: "DELETE", path: itemURL(id, gone), body: `{"version":1}`}); rec.Code != 204 {
		t.Fatalf("delete = %d", rec.Code)
	}
	before := snapshot(hn.store)
	for _, p := range []string{itemURL(id, gone), itemURL(id, 9999), itemURL(id, foreign), itemsURL(id) + "/01", itemsURL(id) + "/-1",
		itemsURL(id) + "/99999999999999999999"} {
		for _, c := range []struct{ method, body string }{{"PUT", body(food(), "version", 1)}, {"DELETE", `{"version":1}`}} {
			rec := hn.as(pOwner, req{method: c.method, path: p, body: c.body})
			wantCode(t, c.method+" "+p, rec, 410, "item_gone")
			if strings.Contains(rec.Body.String(), "Theirs") {
				t.Errorf("%s %s reveals the other trip's item", c.method, p)
			}
		}
	}
	if snapshot(hn.store) != before {
		t.Error("a gone write changed rows")
	}
}

func TestItemCapIs500(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	id := seedLong(hn.store)
	first := seedFood(hn.store, id, "n", "2027-03-02", 1)
	for i := 1; i < maxItemsPerTrip; i++ {
		seedFood(hn.store, id, "n", "2027-03-02", 1)
	}
	other := seedLong(hn.store)
	createItem(t, hn, other, body(food())) // another trip's items never count
	before := snapshot(hn.store)
	wantCode(t, "501st", hn.as(pOwner, req{method: "POST", path: itemsURL(id), body: body(food())}), 409, "too_many_items")
	if snapshot(hn.store) != before {
		t.Error("the refused create changed rows")
	}
	if logs := hn.logs.String(); !strings.Contains(logs, "item cap reached") || !strings.Contains(logs, fmt.Sprintf("count=%d", maxItemsPerTrip)) {
		t.Errorf("item cap not logged with its count: %q", logs)
	}
	// An update at the cap is not a create.
	if rec := hn.as(pOwner, req{method: "PUT", path: itemURL(id, first), body: body(food(), "version", 1)}); rec.Code != 200 {
		t.Errorf("update at the cap = %d %q", rec.Code, rec.Body.String())
	}
	if rec := hn.as(pOwner, req{method: "DELETE", path: itemURL(id, first), body: `{"version":2}`}); rec.Code != 204 {
		t.Fatalf("delete = %d", rec.Code)
	}
	createItem(t, hn, id, body(food()))
}

// ---- body size --------------------------------------------------------------------------------------------------------------

// escapeAll writes every rune of s as a JSON \uXXXX escape (a surrogate pair for a rune above the BMP).
func escapeAll(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r > 0xFFFF {
			hi, lo := utf16.EncodeRune(r)
			fmt.Fprintf(&b, `\u%04x\u%04x`, hi, lo)
		} else {
			fmt.Fprintf(&b, `\u%04x`, r)
		}
	}
	return b.String()
}

func TestLargestValidItemFitsTheItemLimit(t *testing.T) {
	for _, c := range []struct{ name, r string }{{"BMP", "é"}, {"surrogate pairs", "😀"}} {
		hn := newHarness(t)
		id := seedLong(hn.store)
		text := func(n int) string { return `"` + escapeAll(strings.Repeat(c.r, n)) + `"` }
		link := `"` + escapeAll("https://e.co/"+strings.Repeat("a", maxLinkBytes-len("https://e.co/"))) + `"`
		b := fmt.Sprintf(`{"type":"food","title":%s,"start_date":"2027-03-02","confirmation_number":%s,"address":%s,"link":%s,"cost":%s,"notes":%s,"version":1}`,
			text(maxItemTitleRunes), text(maxConfirmRunes), text(maxAddressRunes), link, text(maxCostRunes), text(maxNotesRunes))
		if len(b) >= maxItemBody {
			t.Fatalf("%s: the largest item is %d bytes, not under %d: raise maxItemBody", c.name, len(b), maxItemBody)
		}
		rec := hn.as(pOwner, req{method: "POST", path: itemsURL(id), body: b})
		if rec.Code != 201 {
			t.Fatalf("%s create = %d", c.name, rec.Code)
		}
		var got itemResp
		decode(t, rec.Body.String(), &got)
		if len(got.Item.Link) != maxLinkBytes || got.Item.Notes != strings.Repeat(c.r, maxNotesRunes) {
			t.Fatalf("%s stored link %d bytes, notes %d bytes", c.name, len(got.Item.Link), len(got.Item.Notes))
		}
		if rec := hn.as(pOwner, req{method: "PUT", path: itemURL(id, got.Item.ID), body: b}); rec.Code != 200 {
			t.Fatalf("%s update = %d %q", c.name, rec.Code, rec.Body.String())
		}
	}
}

func TestItemBodyOverTheItemLimitIs413(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	iid := seedFood(hn.store, id, "Dinner", "2027-03-02", 1)
	over := strings.Repeat("p", maxItemBody+1)
	for _, chunk := range []bool{false, true} {
		wantCode(t, "POST", hn.as(pOwner, req{method: "POST", path: itemsURL(id), body: over, chunk: chunk}), 413, "too_large")
		wantCode(t, "PUT", hn.as(pOwner, req{method: "PUT", path: itemURL(id, iid), body: over, chunk: chunk}), 413, "too_large")
	}
	wantCode(t, "DELETE 4097", hn.as(pOwner, req{method: "DELETE", path: itemURL(id, iid), body: strings.Repeat("p", maxBody+1)}), 413, "too_large")
}

func TestItemStoreFailureIs500WithoutTitles(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	id := seedLong(hn.store)
	hn.store.failItemStore = errBoom
	for _, c := range []struct{ method, path, body, op string }{
		{"GET", itemsURL(id), "", "list items"},
		{"POST", itemsURL(id), body(food(), "title", "ZzTitleQ"), "create item"},
	} {
		wantCode(t, c.op, hn.as(pOwner, req{method: c.method, path: c.path, body: c.body}), 500, "internal")
		if log := hn.logs.String(); !strings.Contains(log, c.op+" failed") {
			t.Errorf("log lacks %q: %s", c.op+" failed", log)
		}
	}
	if log := hn.logs.String(); strings.Contains(log, "ZzTitleQ") || strings.Contains(log, pOwner) {
		t.Errorf("log leaks: %s", log)
	}
}
