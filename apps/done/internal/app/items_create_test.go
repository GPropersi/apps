package app

import (
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

func postItem(hn *harness, body string) *httptest.ResponseRecorder {
	hn.t.Helper()
	return hn.do(req{method: "POST", path: "/api/items", json: true, body: body})
}

// itemBody builds a valid once-a-day body with the given overrides spliced in as raw JSON key:value pairs.
func itemBody(extra ...string) string {
	return `{"name":"Walk","emoji":"x","color":1,"mode":"once","target_kind":"none"` + strings.Join(append([]string{""}, extra...), ",") + `}`
}

func TestCreateItemEveryTupleShape(t *testing.T) {
	for name, c := range map[string]struct{ body, want string }{
		"once none": {
			`{"name":"Walk","emoji":"x","color":1,"mode":"once","target_kind":"none"}`,
			`"mode":"once","target_kind":"none","target_value":null,"daily_goal":null`,
		},
		"once days": {
			`{"name":"Walk","emoji":"x","color":1,"mode":"once","target_kind":"days","target_value":7}`,
			`"mode":"once","target_kind":"days","target_value":7,"daily_goal":null`,
		},
		"counts none": {
			`{"name":"Walk","emoji":"x","color":1,"mode":"counts","target_kind":"none","target_value":null,"daily_goal":null}`,
			`"mode":"counts","target_kind":"none","target_value":null,"daily_goal":null`,
		},
		"counts total": {
			`{"name":"Walk","emoji":"x","color":1,"mode":"counts","target_kind":"total","target_value":10000}`,
			`"mode":"counts","target_kind":"total","target_value":10000,"daily_goal":null`,
		},
		"counts days": {
			`{"name":"Walk","emoji":"x","color":1,"mode":"counts","target_kind":"days","target_value":1,"daily_goal":999}`,
			`"mode":"counts","target_kind":"days","target_value":1,"daily_goal":999`,
		},
	} {
		hn := newHarness(t)
		rec := postItem(hn, c.body)
		want := `{"id":1,"name":"Walk","emoji":"x","color":1,` + c.want + `,"sharing_mode":"each","archived":false,"has_logs":false}`
		wantBody(t, name, rec, 201, want)
	}
}

func TestCreateItemStoresTrimmedValuesAndOneMember(t *testing.T) {
	hn := newHarness(t)
	rec := postItem(hn, `{"name":"  Walk  \t","emoji":" x ","color":0,"mode":"once","target_kind":"none"}`)
	if rec.Code != 201 {
		t.Fatalf("create = %d %q", rec.Code, rec.Body.String())
	}
	if it := hn.store.items[1]; it.Name != "Walk" || it.Emoji != "x" {
		t.Fatalf("stored name %q emoji %q, want trimmed", it.Name, it.Emoji)
	}
	if len(hn.store.itemMembers) != 1 || hn.store.itemMembers[0].Email != testEmail || hn.store.itemMembers[0].Position != 0 {
		t.Fatalf("members = %+v, want one row for the creator at position 0", hn.store.itemMembers)
	}
}

func TestCreateItemTargetValueAbsentEqualsNull(t *testing.T) {
	a, b := newHarness(t), newHarness(t)
	ra := postItem(a, itemBody())
	rb := postItem(b, itemBody(`"target_value":null`, `"daily_goal":null`))
	if ra.Code != 201 || ra.Body.String() != rb.Body.String() {
		t.Fatalf("absent = %d %q, null = %d %q", ra.Code, ra.Body.String(), rb.Code, rb.Body.String())
	}
}

func TestCreateItemNewItemListsLast(t *testing.T) {
	hn := newHarness(t)
	for i := 0; i < 3; i++ {
		if rec := postItem(hn, itemBody()); rec.Code != 201 {
			t.Fatalf("create %d = %d", i, rec.Code)
		}
	}
	rec := hn.do(req{method: "GET", path: "/api/items"})
	var got struct{ Items []itemJSON }
	decode(t, rec.Body.String(), &got)
	if len(got.Items) != 3 || got.Items[0].ID != 1 || got.Items[1].ID != 2 || got.Items[2].ID != 3 {
		t.Fatalf("list = %+v, want ids 1,2,3 in creation order", got.Items)
	}
}

func TestCreateItemAcceptedEdgeValues(t *testing.T) {
	hn := newHarness(t)
	for name, body := range map[string]string{
		"60 emoji name":       `{"name":"` + strings.Repeat("\U0001F600", 60) + `","emoji":"x","color":5,"mode":"once","target_kind":"none"}`,
		"32 byte ZWJ emoji":   `{"name":"a","emoji":"👩🏽‍👩‍👧‍👦️","color":0,"mode":"once","target_kind":"none"}`,
		"ZWJ family emoji":    `{"name":"a","emoji":"👨‍👩‍👧‍👦","color":0,"mode":"once","target_kind":"none"}`,
		"32 byte emoji":       `{"name":"a","emoji":"` + strings.Repeat("a", 32) + `","color":0,"mode":"once","target_kind":"none"}`,
		"visible beside ZWSP": `{"name":"​a","emoji":"x","color":0,"mode":"once","target_kind":"none"}`,
	} {
		if rec := postItem(hn, body); rec.Code != 201 {
			t.Errorf("%s = %d %q, want 201", name, rec.Code, rec.Body.String())
		}
	}
}

func TestCreateItemInvalidBodies(t *testing.T) {
	const tail = `,"color":1,"mode":"once","target_kind":"none"}`
	const head = `{"name":"Walk","emoji":"x"`
	inv := func(field string) string {
		if field == "" {
			return `{"error":"invalid"}`
		}
		return `{"error":"invalid","field":"` + field + `"}`
	}
	cases := map[string]struct{ body, field string }{
		"whitespace name":       {`{"name":"   ","emoji":"x"` + tail, "name"},
		"ZWSP-only name":        {`{"name":"​","emoji":"x"` + tail, "name"},
		"ZWJ-only name":         {`{"name":"‍","emoji":"x"` + tail, "name"},
		"bidi mark only name":   {`{"name":"‎","emoji":"x"` + tail, "name"},
		"61 code points":        {`{"name":"` + strings.Repeat("a", 61) + `","emoji":"x"` + tail, "name"},
		"NUL in name":           {`{"name":"a\u0000b","emoji":"x"` + tail, "name"},
		"newline in name":       {`{"name":"a\nb","emoji":"x"` + tail, "name"},
		"name null":             {`{"name":null,"emoji":"x"` + tail, "name"},
		"name missing":          {`{"emoji":"x"` + tail, "name"},
		"empty emoji":           {`{"name":"a","emoji":""` + tail, "emoji"},
		"ZWSP-only emoji":       {`{"name":"a","emoji":"​"` + tail, "emoji"},
		"33 byte emoji":         {`{"name":"a","emoji":"` + strings.Repeat("a", 33) + `"` + tail, "emoji"},
		"color 6":               {head + `,"color":6,"mode":"once","target_kind":"none"}`, "color"},
		"color -1":              {head + `,"color":-1,"mode":"once","target_kind":"none"}`, "color"},
		"color string":          {head + `,"color":"1","mode":"once","target_kind":"none"}`, "color"},
		"color 1.5":             {head + `,"color":1.5,"mode":"once","target_kind":"none"}`, "color"},
		"unknown mode":          {head + `,"color":1,"mode":"weekly","target_kind":"none"}`, "mode"},
		"unknown kind":          {head + `,"color":1,"mode":"once","target_kind":"hourly"}`, "target_kind"},
		"total on once":         {head + `,"color":1,"mode":"once","target_kind":"total","target_value":5}`, "target_kind"},
		"days 8":                {head + `,"color":1,"mode":"once","target_kind":"days","target_value":8}`, "target_value"},
		"days 0":                {head + `,"color":1,"mode":"once","target_kind":"days","target_value":0}`, "target_value"},
		"total 10001":           {head + `,"color":1,"mode":"counts","target_kind":"total","target_value":10001}`, "target_value"},
		"days counts no goal":   {head + `,"color":1,"mode":"counts","target_kind":"days","target_value":3}`, "daily_goal"},
		"days counts goal 1000": {head + `,"color":1,"mode":"counts","target_kind":"days","target_value":3,"daily_goal":1000}`, "daily_goal"},
		"days once with goal":   {head + `,"color":1,"mode":"once","target_kind":"days","target_value":3,"daily_goal":2}`, "daily_goal"},
		"goal on none":          {head + `,"color":1,"mode":"once","target_kind":"none","daily_goal":2}`, "daily_goal"},
		"value on none":         {head + `,"color":1,"mode":"once","target_kind":"none","target_value":2}`, "target_value"},
		"missing required key":  {`{"name":"a","emoji":"x","color":1,"mode":"once"}`, "target_kind"},
		"unknown key":           {`{"sharing_mode":"each","name":"a","emoji":"x"` + tail, "sharing_mode"},
		"two unknown keys":      {`{"zebra":1,"alpha":2,"name":"a","emoji":"x"` + tail, "alpha"},
		"unknown beats value":   {`{"zebra":1,"name":"","emoji":"x"` + tail, "zebra"},
		"emoji before color":    {`{"name":"a","emoji":"","color":9,"mode":"once","target_kind":"none"}`, "emoji"},
		"per-key beats tuple":   {head + `,"color":9,"mode":"once","target_kind":"total"}`, "color"},
		"value string":          {head + `,"color":1,"mode":"once","target_kind":"days","target_value":"3"}`, "target_value"},
		"value 1.5":             {head + `,"color":1,"mode":"once","target_kind":"days","target_value":1.5}`, "target_value"},
		"goal string":           {head + `,"color":1,"mode":"once","target_kind":"none","daily_goal":"2"}`, "daily_goal"},
		"total with goal":       {head + `,"color":1,"mode":"counts","target_kind":"total","target_value":5,"daily_goal":2}`, "daily_goal"},
		"total 0":               {head + `,"color":1,"mode":"counts","target_kind":"total","target_value":0}`, "target_value"},
		"total no value":        {head + `,"color":1,"mode":"counts","target_kind":"total"}`, "target_value"},
		"counts days goal 0":    {head + `,"color":1,"mode":"counts","target_kind":"days","target_value":3,"daily_goal":0}`, "daily_goal"},
		"counts days 8":         {head + `,"color":1,"mode":"counts","target_kind":"days","target_value":8,"daily_goal":2}`, "target_value"},
		"counts days 0":         {head + `,"color":1,"mode":"counts","target_kind":"days","target_value":0,"daily_goal":2}`, "target_value"},
		"counts none value":     {head + `,"color":1,"mode":"counts","target_kind":"none","target_value":2}`, "target_value"},
		"huge value":            {head + `,"color":1,"mode":"once","target_kind":"days","target_value":3000000000}`, "target_value"},
		"huge value bad goal":   {head + `,"color":1,"mode":"once","target_kind":"days","target_value":3000000000,"daily_goal":"x"}`, "daily_goal"},
		"emoji spaces only":     {`{"name":"a","emoji":"   "` + tail, "emoji"},
		"emoji NUL":             {`{"name":"a","emoji":"a\u0000"` + tail, "emoji"},
		"emoji newline":         {`{"name":"a","emoji":"a\nb"` + tail, "emoji"},
		"emoji ZWJ only":        {`{"name":"a","emoji":"‍"` + tail, "emoji"},
		"emoji bidi only":       {`{"name":"a","emoji":"‎"` + tail, "emoji"},
		"emoji 9 four-byte":     {`{"name":"a","emoji":"` + strings.Repeat("\U0001F600", 9) + `"` + tail, "emoji"},
		"not an object":         {`[]`, ""},
		"null body":             {`null`, ""},
		"trailing data":         {itemBody() + ` {}`, ""},
		"invalid utf8 in name":  {"{\"name\":\"a\xffb\",\"emoji\":\"x\"" + tail, ""},
	}
	for name, c := range cases {
		hn := newHarness(t)
		rec := postItem(hn, c.body)
		if rec.Code != 400 || strings.TrimSpace(rec.Body.String()) != inv(c.field) {
			t.Errorf("%s = %d %q, want 400 %s", name, rec.Code, rec.Body.String(), inv(c.field))
		}
		if len(hn.store.items) != 0 || len(hn.store.itemMembers) != 0 {
			t.Errorf("%s stored something: %+v %+v", name, hn.store.items, hn.store.itemMembers)
		}
	}
}

func TestCreateItemCap(t *testing.T) {
	hn := newHarness(t)
	for i := int64(1); i < maxItemsPerPerson; i++ {
		hn.store.seedItemMember(db.ItemMember{ItemID: 1000 + i, Email: testEmail, Position: i})
	}
	if rec := postItem(hn, itemBody()); rec.Code != 201 {
		t.Fatalf("500th item = %d %q, want 201", rec.Code, rec.Body.String())
	}
	before := len(hn.store.items)
	rec := postItem(hn, itemBody())
	wantBody(t, "501st", rec, 409, `{"error":"too_many_items"}`)
	if len(hn.store.items) != before || len(hn.store.itemMembers) != maxItemsPerPerson {
		t.Fatalf("501st stored something: %d items, %d members", len(hn.store.items), len(hn.store.itemMembers))
	}
}

func TestCreateItemMemberFailureRollsBackTheItem(t *testing.T) {
	hn := newHarness(t)
	hn.store.failInsertItemMember = errBoom
	rec := postItem(hn, itemBody())
	wantBody(t, "create", rec, 500, `{"error":"internal"}`)
	if len(hn.store.items) != 0 || len(hn.store.itemMembers) != 0 {
		t.Fatalf("a failed create left rows: %+v %+v", hn.store.items, hn.store.itemMembers)
	}
}

func TestCreateItemCheckViolationIs400(t *testing.T) {
	hn := newHarness(t)
	hn.store.failInsertItem = &pgconn.PgError{Code: "23514", ConstraintName: "items_target_check"}
	wantBody(t, "create", postItem(hn, itemBody()), 400, `{"error":"invalid"}`)
	hn.store.failInsertItem = &pgconn.PgError{Code: "23514", ConstraintName: "other_check"}
	wantBody(t, "create", postItem(hn, itemBody()), 500, `{"error":"internal"}`)
}

func TestCreateItemCountFailureIs500(t *testing.T) {
	hn := newHarness(t)
	hn.store.failCountViewerItems = errBoom
	wantBody(t, "create", postItem(hn, itemBody()), 500, `{"error":"internal"}`)
}

func TestCreateItemWithoutJSONContentTypeIs415(t *testing.T) {
	hn := newHarness(t)
	rec := hn.do(req{method: "POST", path: "/api/items", body: itemBody()})
	if rec.Code != 415 {
		t.Fatalf("POST without content type = %d, want 415", rec.Code)
	}
}
