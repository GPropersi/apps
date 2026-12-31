package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
)

const (
	alice = "alice@example.test"
	bob   = "bob@example.test"
	carol = "carol@example.test"
)

// as sends a JSON request as the given identity to the real router.
func (hn *harness) as(email, method, path, body string) *httptest.ResponseRecorder {
	hn.t.Helper()
	return hn.do(req{method: method, path: path, body: body, json: true, header: map[string]string{"X-Test-Email": email}})
}

func (hn *harness) wantStatus(rec *httptest.ResponseRecorder, status int, code string) {
	hn.t.Helper()
	if rec.Code != status {
		hn.t.Fatalf("status %d, want %d (body %q)", rec.Code, status, rec.Body.String())
	}
	if code != "" {
		var got struct{ Error string }
		decode(hn.t, rec.Body.String(), &got)
		if got.Error != code {
			hn.t.Fatalf("error %q, want %q", got.Error, code)
		}
	}
}

type bday struct {
	ID              int64   `json:"id"`
	Name            string  `json:"name"`
	Month           int     `json:"month"`
	Day             int     `json:"day"`
	Year            *int    `json:"year"`
	Yearly          bool    `json:"yearly"`
	IsMine          bool    `json:"is_mine"`
	OwnerEmail      string  `json:"owner_email"`
	ReminderOffsets []int16 `json:"reminder_offsets"`
	Kind            kindRef `json:"kind"`
	OwnerKindName   string  `json:"owner_kind_name"`
	KindSource      string  `json:"kind_source"`
	SendHour        *int    `json:"send_hour"`
}

// kindRef is the kind object on a date response.
type kindRef struct {
	ID      int64  `json:"id"`
	Name    string `json:"name"`
	BuiltIn bool   `json:"built_in"`
	Tint    int    `json:"tint"`
	// The viewer's effective section toggles for this kind.
	GiftIdeas bool `json:"gift_ideas"`
	Notes     bool `json:"notes"`
}

type gift struct {
	ID          int64  `json:"id"`
	Text        string `json:"text"`
	Shared      bool   `json:"shared"`
	AuthorEmail string `json:"author_email"`
	Mine        bool   `json:"mine"`
}

type detail struct {
	Birthday bday      `json:"birthday"`
	Shares   *[]string `json:"shares"`
	Gifts    []gift    `json:"gifts"`
}

func (hn *harness) create(email, body string) bday {
	hn.t.Helper()
	rec := hn.as(email, "POST", "/api/birthdays", body)
	hn.wantStatus(rec, 201, "")
	var b bday
	decode(hn.t, rec.Body.String(), &b)
	return b
}

func (hn *harness) detail(email string, id int64) (detail, int) {
	hn.t.Helper()
	rec := hn.as(email, "GET", fmt.Sprintf("/api/birthdays/%d", id), "")
	var d detail
	if rec.Code == 200 {
		decode(hn.t, rec.Body.String(), &d)
	}
	return d, rec.Code
}

func (hn *harness) share(owner string, id int64, to string) {
	hn.t.Helper()
	hn.wantStatus(hn.as(owner, "POST", fmt.Sprintf("/api/birthdays/%d/shares", id), `{"email":"`+to+`"}`), 201, "")
}

func (hn *harness) addGift(email string, id int64, text string, shared bool) gift {
	hn.t.Helper()
	rec := hn.as(email, "POST", fmt.Sprintf("/api/birthdays/%d/gifts", id), fmt.Sprintf(`{"text":%q,"shared":%t}`, text, shared))
	hn.wantStatus(rec, 201, "")
	var g gift
	decode(hn.t, rec.Body.String(), &g)
	return g
}

func giftTexts(d detail) []string {
	out := []string{}
	for _, g := range d.Gifts {
		out = append(out, g.Text)
	}
	slices.Sort(out)
	return out
}

const sam = `{"name":"Sam Rivera","month":11,"day":21,"year":1990}`

// realWrites lists every write route of the real router (the probe-router tests do not notice a real route that
// drops stateChanging).
var realWrites = []struct {
	method, path string
}{
	{"POST", "/api/me/cutover-notice/dismiss"}, {"PATCH", "/api/settings"}, {"POST", "/api/birthdays"}, {"PUT", "/api/birthdays/1"}, {"DELETE", "/api/birthdays/1"},
	{"PUT", "/api/birthdays/1/reminders"}, {"POST", "/api/birthdays/1/shares"}, {"DELETE", "/api/birthdays/1/shares"},
	{"PUT", "/api/birthdays/1/kind"}, {"DELETE", "/api/birthdays/1/kind"},
	{"POST", "/api/birthdays/1/gifts"}, {"PATCH", "/api/gifts/1"}, {"DELETE", "/api/gifts/1"},
	{"PUT", "/api/birthdays/1/note"}, {"DELETE", "/api/birthdays/1/note"},
	{"PUT", "/api/birthdays/1/send-hour"}, {"DELETE", "/api/birthdays/1/send-hour"},
	{"POST", "/api/notify/ntfy"}, {"POST", "/api/notify/ntfy/reset"}, {"POST", "/api/notify/destinations"},
	{"POST", "/api/notify/destinations/1/check"}, {"DELETE", "/api/notify/destinations/1"},
	{"POST", "/api/notify/ntfy/test"}, {"POST", "/api/notify/destinations/1/test"},
	{"POST", "/api/kinds"}, {"PATCH", "/api/kinds/1"}, {"DELETE", "/api/kinds/1"},
	{"POST", "/api/birthdays/kind"},
	{"PUT", "/api/kinds/1/routing"}, {"DELETE", "/api/kinds/1/routing"},
	{"PUT", "/api/birthdays/1/routing"}, {"DELETE", "/api/birthdays/1/routing"},
	{"DELETE", "/api/birthdays/sent/1"},
	{"POST", "/api/birthdays/incoming/1/decline"}, {"POST", "/api/birthdays/incoming/1/accept"},
	{"POST", "/api/birthdays/send"},
	{"PUT", "/api/birthdays/1/linked-with"}, {"DELETE", "/api/birthdays/1/link"},
}

// bodyCap is the repeat count of "p" that overflows a route's body cap: 4 KiB for most routes, 16 KiB for the bulk route.
func bodyCap(path string) int {
	if path == "/api/birthdays/kind" || path == "/api/birthdays/incoming/1/accept" || path == "/api/birthdays/send" {
		return 16384
	}
	return 4096
}

func TestEveryRealWriteRouteHasTheWriteGuard(t *testing.T) {
	hn := newHarness(t)
	hn.create(alice, sam) // id 1 exists, so a missing guard would otherwise reach a handler that answers 200/204
	for _, rt := range realWrites {
		big := `{"x":"` + strings.Repeat("p", bodyCap(rt.path)) + `"}`
		cross := hn.do(req{method: rt.method, path: rt.path, json: true, body: `{}`, header: map[string]string{"Origin": "https://evil.example"}})
		if cross.Code != 403 {
			t.Errorf("%s %s cross-site = %d, want 403", rt.method, rt.path, cross.Code)
		}
		fetch := hn.do(req{method: rt.method, path: rt.path, json: true, body: `{}`, header: map[string]string{"Sec-Fetch-Site": "cross-site"}})
		if fetch.Code != 403 {
			t.Errorf("%s %s cross-site fetch = %d, want 403", rt.method, rt.path, fetch.Code)
		}
		if rec := hn.do(req{method: rt.method, path: rt.path, body: `{}`, header: map[string]string{"Content-Type": "text/plain"}}); rec.Code != 415 {
			t.Errorf("%s %s text/plain = %d, want 415", rt.method, rt.path, rec.Code)
		}
		if rec := hn.do(req{method: rt.method, path: rt.path, json: true, body: big}); rec.Code != 413 {
			t.Errorf("%s %s oversized = %d, want 413", rt.method, rt.path, rec.Code)
		}
	}
	if d, code := hn.detail(alice, 1); code != 200 || d.Birthday.Name != "Sam Rivera" {
		t.Fatal("a refused write changed the birthday")
	}
}

func TestEveryNewRouteIs401WithoutIdentity(t *testing.T) {
	hn := newHarness(t)
	routes := append([]struct {
		method, path string
	}{
		{"GET", "/api/me"}, {"GET", "/api/birthdays"}, {"GET", "/api/birthdays/1"}, {"GET", "/api/notify/destinations"}, {"GET", "/api/kinds"}, {"GET", "/api/routing"}, {"GET", "/api/members?q=ab&birthday=1"},
		{"GET", "/api/members/recipients?q=ab"}, {"GET", "/api/birthdays/sent"},
		{"GET", "/api/birthdays/incoming"}}, realWrites...)
	for _, rt := range routes {
		rec := hn.do(req{method: rt.method, path: rt.path, noAuth: true, json: true, body: `{}`})
		if rec.Code != 401 {
			t.Errorf("%s %s = %d, want 401", rt.method, rt.path, rec.Code)
		}
	}
}

func TestMeReturnsSettings(t *testing.T) {
	hn := newHarness(t)
	rec := hn.as("  Sam@Example.com ", "GET", "/api/me", "")
	var got struct {
		Email    string
		Settings struct {
			AutoRemind     bool    `json:"auto_remind"`
			DefaultOffsets []int16 `json:"default_offsets"`
			StartTab       string  `json:"start_tab"`
			ColorScheme    string  `json:"color_scheme"`
			Destinations   int     `json:"destinations"`
		}
	}
	decode(t, rec.Body.String(), &got)
	if rec.Code != 200 || got.Email != "sam@example.com" || got.Settings.AutoRemind || got.Settings.StartTab != "auto" ||
		got.Settings.ColorScheme != "confetti" || !slices.Equal(got.Settings.DefaultOffsets, []int16{14, 7, 1}) {
		t.Fatalf("me = %d %s", rec.Code, rec.Body.String())
	}
	var keys map[string]any
	decode(t, rec.Body.String(), &keys)
	if len(keys) != 4 || keys["email"] == nil || keys["settings"] == nil {
		t.Fatalf("me keys = %s, want exactly email, settings, cutover_notice and cutover_dropped", rec.Body.String())
	}
	if n, present := keys["cutover_notice"]; !present || n != nil || keys["cutover_dropped"] != false {
		t.Fatalf("me = %s, want cutover_notice null and cutover_dropped false", rec.Body.String())
	}
}

type meNotice struct {
	Notice  *string `json:"cutover_notice"`
	Dropped bool    `json:"cutover_dropped"`
}

func (hn *harness) meNotice(email string) meNotice {
	hn.t.Helper()
	rec := hn.as(email, "GET", "/api/me", "")
	hn.wantStatus(rec, 200, "")
	var got meNotice
	decode(hn.t, rec.Body.String(), &got)
	return got
}

func (hn *harness) setNotice(email, notice string, dropped bool) {
	hn.t.Helper()
	hn.as(email, "GET", "/api/me", "") // creates the user
	hn.store.mu.Lock()
	defer hn.store.mu.Unlock()
	u := hn.store.users[email]
	u.CutoverNotice = pgtype.Text{String: notice, Valid: true}
	u.CutoverDropped = dropped
	hn.store.users[email] = u
}

func TestMeReturnsEachCutoverNotice(t *testing.T) {
	for _, notice := range []string{"owner", "recipient", "both"} {
		hn := newHarness(t)
		hn.setNotice(alice, notice, false)
		if got := hn.meNotice(alice); got.Notice == nil || *got.Notice != notice || got.Dropped {
			t.Errorf("notice %q: me = %+v", notice, got)
		}
	}
	hn := newHarness(t)
	hn.setNotice(alice, "owner", true)
	if got := hn.meNotice(alice); got.Notice == nil || *got.Notice != "owner" || !got.Dropped {
		t.Errorf("dropped: me = %+v", got)
	}
}

func TestDismissCutoverNotice(t *testing.T) {
	hn := newHarness(t)
	hn.setNotice(alice, "both", true)
	hn.setNotice("bob@example.com", "recipient", true)
	for i := 0; i < 2; i++ {
		rec := hn.as(alice, "POST", "/api/me/cutover-notice/dismiss", `{}`)
		if rec.Code != 204 || rec.Body.Len() != 0 {
			t.Fatalf("dismiss #%d = %d %q, want 204 with no body", i+1, rec.Code, rec.Body.String())
		}
		if got := hn.meNotice(alice); got.Notice != nil || got.Dropped {
			t.Fatalf("after dismiss #%d me = %+v, want null/false", i+1, got)
		}
	}
	if got := hn.meNotice("bob@example.com"); got.Notice == nil || *got.Notice != "recipient" || !got.Dropped {
		t.Fatalf("another user's notice changed: %+v", got)
	}
}

func TestDismissCutoverNoticeFailureIs500(t *testing.T) {
	hn := newHarness(t)
	hn.setNotice(alice, "owner", true)
	hn.store.failClearCutover = errors.New("boom")
	rec := hn.as(alice, "POST", "/api/me/cutover-notice/dismiss", `{}`)
	hn.wantStatus(rec, 500, "internal")
	if got := hn.meNotice(alice); got.Notice == nil {
		t.Fatal("a failed dismiss cleared the notice")
	}
}

func TestMixedCaseIdentityIsLowercasedAndMatchesAShare(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.share(alice, b.ID, "sam@example.com")
	rec := hn.as("Sam@Example.com", "GET", "/api/birthdays", "")
	var got struct{ Birthdays []bday }
	decode(t, rec.Body.String(), &got)
	if len(got.Birthdays) != 1 || got.Birthdays[0].ID != b.ID {
		t.Fatalf("a mixed-case identity did not see the share: %s", rec.Body.String())
	}
	if _, ok := hn.store.users["sam@example.com"]; !ok || len(hn.store.users) != 2 {
		t.Fatalf("users = %v, want the lowercase address", hn.store.users)
	}
	// A share typed in mixed case is stored lowercase too.
	hn.wantStatus(hn.as(alice, "POST", fmt.Sprintf("/api/birthdays/%d/shares", b.ID), `{"email":" SAM@example.com "}`), 200, "")
}

func TestCreateRemindMatrix(t *testing.T) {
	for _, auto := range []bool{false, true} {
		for name, c := range map[string]struct {
			body string
			want []int16
		}{
			"omitted": {sam, map[bool][]int16{false: {}, true: {1, 0}}[auto]},
			"true":    {`{"name":"Sam","month":11,"day":21,"remind":true}`, []int16{1, 0}},
			"false":   {`{"name":"Sam","month":11,"day":21,"remind":false}`, []int16{}},
		} {
			hn := newHarness(t)
			hn.wantStatus(hn.as(alice, "PATCH", "/api/settings", fmt.Sprintf(`{"auto_remind":%t,"default_offsets":[0,1]}`, auto)), 200, "")
			b := hn.create(alice, c.body)
			if !slices.Equal(b.ReminderOffsets, c.want) {
				t.Errorf("auto=%t %s: created offsets %v, want %v", auto, name, b.ReminderOffsets, c.want)
			}
			d, _ := hn.detail(alice, b.ID)
			if !slices.Equal(d.Birthday.ReminderOffsets, c.want) {
				t.Errorf("auto=%t %s: stored offsets %v, want %v", auto, name, d.Birthday.ReminderOffsets, c.want)
			}
		}
	}
}

func TestCreateValidation(t *testing.T) {
	hn := newHarness(t)
	long := strings.Repeat("x", 101)
	for name, c := range map[string]struct{ body, code string }{
		"empty name":      {`{"name":"  ","month":1,"day":1}`, "invalid_name"},
		"long name":       {`{"name":"` + long + `","month":1,"day":1}`, "invalid_name"},
		"nul in name":     {`{"name":"a\u0000b","month":1,"day":1}`, "invalid_name"},
		"not json":        {`nope`, "invalid_name"},
		"month 13":        {`{"name":"A","month":13,"day":1}`, "invalid_date"},
		"month 0":         {`{"name":"A","month":0,"day":1}`, "invalid_date"},
		"huge month":      {`{"name":"A","month":70000,"day":1}`, "invalid_date"},
		"feb 30":          {`{"name":"A","month":2,"day":30}`, "invalid_date"},
		"apr 31":          {`{"name":"A","month":4,"day":31}`, "invalid_date"},
		"feb 29 2023":     {`{"name":"A","month":2,"day":29,"year":2023}`, "invalid_date"},
		"year 1899":       {`{"name":"A","month":1,"day":1,"year":1899}`, "invalid_year"},
		"year 2201":       {`{"name":"A","month":1,"day":1,"year":2201}`, "invalid_year"},
		"huge year":       {`{"name":"A","month":1,"day":1,"year":99999}`, "invalid_year"},
		"fractional year": {`{"name":"A","month":1,"day":1,"year":1990.5}`, "invalid_year"},
		"string month":    {`{"name":"A","month":"x","day":1}`, "invalid_date"},
		"string day":      {`{"name":"A","month":1,"day":"x"}`, "invalid_date"},
	} {
		// The same bodies are rejected the same way by PUT (on a birthday the caller owns).
		for _, rt := range []struct{ method, path string }{{"POST", "/api/birthdays"}, {"PUT", "/api/birthdays/1"}} {
			if rt.method == "PUT" && hn.store.birthdays == nil {
				hn.create(bob, sam) // id 1, owned by bob
			}
			who := alice
			if rt.method == "PUT" {
				who = bob
			}
			rec := hn.as(who, rt.method, rt.path, c.body)
			if rec.Code != 400 {
				t.Errorf("%s %s = %d, want 400 (%s)", name, rt.method, rec.Code, rec.Body.String())
				continue
			}
			var got struct{ Error string }
			decode(t, rec.Body.String(), &got)
			if got.Error != c.code {
				t.Errorf("%s %s error %q, want %q", name, rt.method, got.Error, c.code)
			}
		}
	}
	// Feb 29 with no year and with a leap year, and a trimmed name, are accepted.
	leap := hn.create(alice, `{"name":"  Leap  ","month":2,"day":29}`)
	if b := hn.create(alice, `{"name":"Leap2","month":2,"day":29,"year":2000}`); b.Year == nil || *b.Year != 2000 {
		t.Fatalf("leap year birthday = %+v", b)
	}
	if d, _ := hn.detail(alice, leap.ID); d.Birthday.Name != "Leap" {
		t.Fatalf("name not trimmed: %q", d.Birthday.Name)
	}
}

func TestPutBirthdayAndOwnerOnlyRule(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.share(alice, b.ID, bob)
	path := fmt.Sprintf("/api/birthdays/%d", b.ID)

	hn.wantStatus(hn.as(bob, "PUT", path, `{"name":"X","month":1,"day":1,"year":null}`), 403, "not_owner")
	hn.wantStatus(hn.as(carol, "PUT", path, `{"name":"X","month":1,"day":1,"year":null}`), 404, "not_found")
	hn.wantStatus(hn.as(alice, "PUT", path, `{"name":"X","month":2,"day":30,"year":null}`), 400, "invalid_date")

	rec := hn.as(alice, "PUT", path, `{"name":"Samantha","month":12,"day":1,"year":null}`)
	hn.wantStatus(rec, 200, "")
	var got bday
	decode(t, rec.Body.String(), &got)
	if got.Name != "Samantha" || got.Month != 12 || got.Year != nil || !got.IsMine {
		t.Fatalf("put = %+v", got)
	}
	if d, _ := hn.detail(bob, b.ID); d.Birthday.Name != "Samantha" || d.Birthday.IsMine || d.Birthday.OwnerEmail != alice {
		t.Fatalf("the recipient sees %+v", d.Birthday)
	}
}

func TestStrangerGets404OnEveryPerIDRoute(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	g := hn.addGift(alice, b.ID, "socks", true)
	id := fmt.Sprintf("/api/birthdays/%d", b.ID)
	for _, rt := range []struct{ method, path, body string }{
		{"GET", id, ""}, {"PUT", id, `{"name":"X","month":1,"day":1,"year":null}`}, {"DELETE", id, `{}`},
		{"PUT", id + "/reminders", `{"offsets":[1]}`}, {"POST", id + "/shares", `{"email":"x@example.test"}`},
		{"DELETE", id + "/shares", `{"email":"x@example.test"}`}, {"POST", id + "/gifts", `{"text":"hi"}`},
		{"PATCH", fmt.Sprintf("/api/gifts/%d", g.ID), `{"shared":false}`}, {"DELETE", fmt.Sprintf("/api/gifts/%d", g.ID), `{}`},
		{"PUT", id + "/note", `{"text":"hi"}`}, {"DELETE", id + "/note", `{}`},
		{"GET", "/api/birthdays/999", ""}, {"GET", "/api/birthdays/abc", ""}, {"PATCH", "/api/gifts/999", `{"shared":true}`},
		{"PUT", "/api/birthdays/999/note", `{"text":"hi"}`}, {"DELETE", "/api/birthdays/999/note", `{}`},
		{"PUT", "/api/birthdays/abc/note", `{"text":"hi"}`}, {"DELETE", "/api/birthdays/abc/note", `{}`},
		{"PUT", id + "/send-hour", `{"send_hour":9}`}, {"DELETE", id + "/send-hour", `{}`},
		{"PUT", "/api/birthdays/999/send-hour", `{"send_hour":9}`}, {"DELETE", "/api/birthdays/999/send-hour", `{}`},
		{"PUT", "/api/birthdays/abc/send-hour", `{"send_hour":9}`}, {"DELETE", "/api/birthdays/abc/send-hour", `{}`},
	} {
		rec := hn.as(carol, rt.method, rt.path, rt.body)
		if rec.Code != 404 {
			t.Errorf("stranger %s %s = %d, want 404 (%s)", rt.method, rt.path, rec.Code, rec.Body.String())
		}
	}
	if d, code := hn.detail(alice, b.ID); code != 200 || len(d.Gifts) != 1 {
		t.Fatal("a stranger's request changed the birthday or its gifts")
	}
	rec := hn.as(carol, "GET", "/api/birthdays", "")
	var list struct{ Birthdays []bday }
	decode(t, rec.Body.String(), &list)
	if len(list.Birthdays) != 0 {
		t.Fatalf("a stranger lists %d birthdays", len(list.Birthdays))
	}
}

func TestSharesOwnerOnlyAndValidation(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	path := fmt.Sprintf("/api/birthdays/%d/shares", b.ID)
	hn.share(alice, b.ID, bob)
	hn.wantStatus(hn.as(alice, "POST", path, `{"email":"bob@example.test"}`), 200, "") // existing share
	hn.wantStatus(hn.as(alice, "POST", path, `{"email":"ALICE@example.test"}`), 400, "self_share")
	for _, e := range []string{"", "nope", "a@b", "a b@c.d", "@c.d", strings.Repeat("a", 250) + "@b.cd", "a\u0000@b.co", "é@b.co", "a@b.cé"} {
		body, _ := json.Marshal(map[string]string{"email": e}) // real JSON escapes, so "\u0000" reaches the handler
		hn.wantStatus(hn.as(alice, "POST", path, string(body)), 400, "invalid_email")
	}
	// A recipient cannot share or unshare (403), and sees no share list.
	hn.wantStatus(hn.as(bob, "POST", path, `{"email":"c@example.test"}`), 403, "not_owner")
	hn.wantStatus(hn.as(bob, "DELETE", path, `{"email":"bob@example.test"}`), 403, "not_owner")
	if d, _ := hn.detail(bob, b.ID); d.Shares != nil {
		t.Fatalf("a recipient got the share list %v", *d.Shares)
	}
	if d, _ := hn.detail(alice, b.ID); d.Shares == nil || !slices.Equal(*d.Shares, []string{bob}) {
		t.Fatalf("owner share list = %v", d.Shares)
	}
	// Unsharing an absent address is 204 and removes nothing, even the owner's own reminders and gifts.
	hn.wantStatus(hn.as(alice, "PUT", fmt.Sprintf("/api/birthdays/%d/reminders", b.ID), `{"offsets":[1]}`), 200, "")
	hn.addGift(alice, b.ID, "mine", false)
	hn.wantStatus(hn.as(alice, "DELETE", path, `{"email":"nobody@example.test"}`), 204, "")
	hn.wantStatus(hn.as(alice, "DELETE", path, `{"email":"alice@example.test"}`), 204, "")
	if d, _ := hn.detail(alice, b.ID); len(d.Gifts) != 1 || !slices.Equal(d.Birthday.ReminderOffsets, []int16{1}) {
		t.Fatalf("an absent-share delete removed the owner's data: %+v", d)
	}
}

func TestGiftVisibilityAndUnshareCleanup(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.share(alice, b.ID, bob)
	hn.share(alice, b.ID, carol)
	hn.addGift(alice, b.ID, "a-private", false)
	hn.addGift(alice, b.ID, "a-shared", true)
	hn.wantStatus(hn.as(alice, "PUT", fmt.Sprintf("/api/birthdays/%d/reminders", b.ID), `{"offsets":[1]}`), 200, "")
	bobPrivate := hn.addGift(bob, b.ID, "b-private", false)
	hn.addGift(bob, b.ID, "b-shared", true)
	hn.wantStatus(hn.as(bob, "PUT", fmt.Sprintf("/api/birthdays/%d/reminders", b.ID), `{"offsets":[0,7]}`), 200, "")

	for who, want := range map[string][]string{
		alice: {"a-private", "a-shared", "b-shared"},
		bob:   {"a-shared", "b-private", "b-shared"},
		carol: {"a-shared", "b-shared"},
	} {
		d, _ := hn.detail(who, b.ID)
		if got := giftTexts(d); !slices.Equal(got, want) {
			t.Errorf("%s sees %v, want %v", who, got, want)
		}
		for _, g := range d.Gifts {
			if g.Mine != (g.AuthorEmail == who) {
				t.Errorf("%s: gift %q mine=%t author=%s", who, g.Text, g.Mine, g.AuthorEmail)
			}
		}
	}

	// Only the author edits a gift; a recipient who can see a shared idea still gets 404.
	hn.wantStatus(hn.as(alice, "PATCH", fmt.Sprintf("/api/gifts/%d", bobPrivate.ID), `{"shared":true}`), 404, "not_found")
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/gifts/%d", bobPrivate.ID), `{}`), 404, "not_found")
	rec := hn.as(bob, "PATCH", fmt.Sprintf("/api/gifts/%d", bobPrivate.ID), `{"shared":true}`)
	hn.wantStatus(rec, 200, "")
	if d, _ := hn.detail(carol, b.ID); !slices.Contains(giftTexts(d), "b-private") {
		t.Fatal("a gift marked shared is not visible to a recipient")
	}
	hn.wantStatus(hn.as(bob, "PATCH", fmt.Sprintf("/api/gifts/%d", bobPrivate.ID), `{}`), 400, "invalid_shared")

	// Unshare bob: he loses access, his ideas and reminders go, carol and alice no longer see his shared idea.
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/birthdays/%d/shares", b.ID), `{"email":"bob@example.test"}`), 204, "")
	if _, code := hn.detail(bob, b.ID); code != 404 {
		t.Fatalf("the ex-recipient still reads the birthday (%d)", code)
	}
	hn.wantStatus(hn.as(bob, "PATCH", fmt.Sprintf("/api/gifts/%d", bobPrivate.ID), `{"shared":false}`), 404, "not_found")
	for _, g := range hn.store.gifts {
		if g.AuthorID == hn.store.users[bob].ID {
			t.Fatal("the ex-recipient's gift ideas remain")
		}
	}
	for _, r := range hn.store.reminders {
		if r.UserID == hn.store.users[bob].ID {
			t.Fatal("the ex-recipient's reminders remain")
		}
	}
	if d, _ := hn.detail(carol, b.ID); !slices.Equal(giftTexts(d), []string{"a-shared"}) {
		t.Fatalf("carol sees %v after the unshare", giftTexts(d))
	}
	if d, _ := hn.detail(alice, b.ID); !slices.Equal(giftTexts(d), []string{"a-private", "a-shared"}) || !slices.Equal(d.Birthday.ReminderOffsets, []int16{1}) {
		t.Fatalf("the unshare removed the owner's own data: %+v", d)
	}
	// Re-sharing starts clean.
	hn.share(alice, b.ID, bob)
	if d, _ := hn.detail(bob, b.ID); len(d.Birthday.ReminderOffsets) != 0 || !slices.Equal(giftTexts(d), []string{"a-shared"}) {
		t.Fatalf("a re-shared recipient sees old data: %+v", d)
	}
}

func TestShareCleanupIsOneTransaction(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.share(alice, b.ID, bob)
	hn.addGift(bob, b.ID, "b-idea", true)
	hn.wantStatus(hn.as(bob, "PUT", fmt.Sprintf("/api/birthdays/%d/reminders", b.ID), `{"offsets":[1]}`), 200, "")

	hn.store.failSharedGifts = errBoom // the last statement of both cleanups fails
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/birthdays/%d/shares", b.ID), `{"email":"bob@example.test"}`), 500, "internal")
	hn.wantStatus(hn.as(bob, "DELETE", fmt.Sprintf("/api/birthdays/%d", b.ID), `{}`), 500, "internal")
	hn.store.failSharedGifts = nil

	if len(hn.store.shares) != 1 || len(hn.store.reminders) != 1 || len(hn.store.gifts) != 1 {
		t.Fatalf("a failed cleanup was partly kept: shares %d reminders %d gifts %d",
			len(hn.store.shares), len(hn.store.reminders), len(hn.store.gifts))
	}
	if _, code := hn.detail(bob, b.ID); code != 200 {
		t.Fatalf("the recipient lost access on a failed unshare (%d)", code)
	}
}

func TestRecipientRemovesBirthdayFromTheirList(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.share(alice, b.ID, bob)
	hn.addGift(bob, b.ID, "b-shared", true)
	hn.addGift(alice, b.ID, "a-private", false)
	hn.wantStatus(hn.as(bob, "PUT", fmt.Sprintf("/api/birthdays/%d/reminders", b.ID), `{"offsets":[1]}`), 200, "")
	hn.wantStatus(hn.as(alice, "PUT", fmt.Sprintf("/api/birthdays/%d/reminders", b.ID), `{"offsets":[0]}`), 200, "")
	hn.wantStatus(hn.as(bob, "DELETE", fmt.Sprintf("/api/birthdays/%d", b.ID), `{}`), 204, "")
	if _, code := hn.detail(bob, b.ID); code != 404 {
		t.Fatalf("the recipient still sees it (%d)", code)
	}
	d, code := hn.detail(alice, b.ID)
	if code != 200 || !slices.Equal(giftTexts(d), []string{"a-private"}) || len(*d.Shares) != 0 || !slices.Equal(d.Birthday.ReminderOffsets, []int16{0}) {
		t.Fatalf("owner view after the recipient left: %+v (%d)", d, code)
	}
	if len(hn.store.reminders) != 1 {
		t.Fatal("the recipient's reminders remain (or the owner's were removed)")
	}
	// The owner's delete removes it for everyone.
	hn.share(alice, b.ID, carol)
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/birthdays/%d", b.ID), `{}`), 204, "")
	if _, code := hn.detail(carol, b.ID); code != 404 || len(hn.store.shares) != 0 {
		t.Fatal("an owner delete left the birthday or its shares")
	}
}

func TestReminderOffsetsValidatedAndDeduped(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	path := fmt.Sprintf("/api/birthdays/%d/reminders", b.ID)
	for _, body := range []string{`{"offsets":[2]}`, `{"offsets":[-1]}`, `{"offsets":[1,3]}`, `{}`, `{"offsets":null}`, `{"offsets":["a"]}`, `nope`,
		`{"offsets":[8]}`, `{"offsets":[13]}`, `{"offsets":[365]}`, `{"offsets":[371]}`, `{"offsets":[-7]}`, `{"offsets":[1.5]}`, `{"offsets":"x"}`} {
		hn.wantStatus(hn.as(alice, "PUT", path, body), 400, "invalid_offsets")
	}
	for body, want := range map[string][]int16{
		`{"offsets":[14]}`: {14}, `{"offsets":[364]}`: {364}, `{"offsets":[0,1,14]}`: {14, 1, 0},
		`{"offsets":[1,14,0,7,14]}`: {14, 7, 1, 0}, `{"offsets":[1,1,7,1]}`: {7, 1},
	} {
		rec := hn.as(alice, "PUT", path, body)
		hn.wantStatus(rec, 200, "")
		var got struct{ Offsets []int16 }
		decode(t, rec.Body.String(), &got)
		if !slices.Equal(got.Offsets, want) || !slices.Equal(hn.store.reminders[0].Offsets, want) {
			t.Fatalf("%s: offsets = %v, stored %v, want the canonical %v", body, got.Offsets, hn.store.reminders[0].Offsets, want)
		}
	}
	rec := hn.as(alice, "PUT", path, `{"offsets":[1]}`)
	hn.wantStatus(rec, 200, "")
	rec = hn.as(alice, "PUT", path, `{"offsets":[]}`)
	hn.wantStatus(rec, 200, "")
	if !strings.Contains(rec.Body.String(), `"offsets":[]`) || len(hn.store.reminders) != 0 {
		t.Fatalf("turning reminders off: %s, rows %d", rec.Body.String(), len(hn.store.reminders))
	}
}

func TestSettingsPatch(t *testing.T) {
	hn := newHarness(t)
	rec := hn.as(alice, "PATCH", "/api/settings", `{"list_view":"calendar"}`)
	hn.wantStatus(rec, 200, "")
	var s struct {
		AutoRemind     bool    `json:"auto_remind"`
		DefaultOffsets []int16 `json:"default_offsets"`
		StartTab       string  `json:"start_tab"`
		ListView       string  `json:"list_view"`
		CalendarZoom   string  `json:"calendar_zoom"`
		ColorScheme    string  `json:"color_scheme"`
	}
	decode(t, rec.Body.String(), &s)
	if s.ListView != "calendar" || s.StartTab != "auto" || s.CalendarZoom != "month" || s.ColorScheme != "confetti" ||
		s.AutoRemind || !slices.Equal(s.DefaultOffsets, []int16{14, 7, 1}) {
		t.Fatalf("a one-field patch changed other fields: %s", rec.Body.String())
	}
	rec = hn.as(alice, "PATCH", "/api/settings", `{"auto_remind":true,"default_offsets":[0,0,1],"color_scheme":"candle"}`)
	hn.wantStatus(rec, 200, "")
	decode(t, rec.Body.String(), &s)
	if !s.AutoRemind || s.ColorScheme != "candle" || s.ListView != "calendar" || !slices.Equal(s.DefaultOffsets, []int16{1, 0}) {
		t.Fatalf("patch = %s", rec.Body.String())
	}
	for body, code := range map[string]string{
		`{}`: "empty", `{"unknown":1}`: "empty",
		`{"start_tab":"nope"}`: "invalid_setting", `{"list_view":"x"}`: "invalid_setting", `{"calendar_zoom":"day"}`: "invalid_setting",
		`{"color_scheme":"neon"}`: "invalid_setting", `{"auto_remind":"yes"}`: "invalid_setting", `nope`: "invalid_setting",
		`{"default_offsets":[]}`: "invalid_offsets", `{"default_offsets":[3]}`: "invalid_offsets",
		`{"default_offsets":[8]}`: "invalid_offsets", `{"default_offsets":[13]}`: "invalid_offsets",
		`{"default_offsets":[365]}`: "invalid_offsets", `{"default_offsets":[371]}`: "invalid_offsets",
		`{"default_offsets":[-7]}`: "invalid_offsets", `{"default_offsets":[1.5]}`: "invalid_setting",
		`{"default_offsets":["a"]}`: "invalid_setting", `{"default_offsets":"x"}`: "invalid_setting",
		`{"list_view":"name","default_offsets":[2]}`: "invalid_offsets",
	} {
		hn.wantStatus(hn.as(alice, "PATCH", "/api/settings", body), 400, code)
	}
	// A rejected patch changed nothing (the earlier valid one stands).
	rec = hn.as(alice, "GET", "/api/me", "")
	if !strings.Contains(rec.Body.String(), `"list_view":"calendar"`) {
		t.Fatalf("me after rejected patches: %s", rec.Body.String())
	}
}

func TestSettingsPatchDefaultNtfy(t *testing.T) {
	hn := newHarness(t)
	me := func() string {
		var got struct {
			Settings struct {
				DefaultNtfy string `json:"default_ntfy"`
			}
		}
		decode(t, hn.as(alice, "GET", "/api/me", "").Body.String(), &got)
		return got.Settings.DefaultNtfy
	}
	patch := func(body string) *httptest.ResponseRecorder { return hn.as(alice, "PATCH", "/api/settings", body) }
	if got := me(); got != "main" {
		t.Fatalf("default = %q", got)
	}
	rec := patch(`{"default_ntfy":"off"}`)
	hn.wantStatus(rec, 200, "")
	if !strings.Contains(rec.Body.String(), `"default_ntfy":"off"`) {
		t.Fatalf("patch = %s", rec.Body.String())
	}
	if got := me(); got != "off" {
		t.Fatalf("after patch = %q", got)
	}
	// Another field alone, or with a null default_ntfy, leaves the stored value unchanged.
	hn.wantStatus(patch(`{"list_view":"name"}`), 200, "")
	hn.wantStatus(patch(`{"list_view":"calendar","default_ntfy":null}`), 200, "")
	if got := me(); got != "off" {
		t.Fatalf("unrelated patches changed default_ntfy: %q", got)
	}
	hn.wantStatus(patch(`{"default_ntfy":null}`), 400, "empty")
	for _, body := range []string{`{"default_ntfy":"own"}`, `{"default_ntfy":1}`, `{"default_ntfy":""}`, `{"default_ntfy":"OFF"}`} {
		hn.wantStatus(patch(body), 400, "invalid_setting")
	}
	if got := me(); got != "off" {
		t.Fatalf("rejected patches changed default_ntfy: %q", got)
	}
	hn.wantStatus(patch(`{"default_ntfy":"main"}`), 200, "")
	if got := me(); got != "main" {
		t.Fatalf("after turning back on = %q", got)
	}
}

func TestSettingsPatchSendHourAndZone(t *testing.T) {
	hn := newHarness(t)
	me := func() (int, string) {
		var got struct {
			Settings struct {
				SendHour int    `json:"send_hour"`
				TimeZone string `json:"time_zone"`
			}
		}
		decode(t, hn.as(alice, "GET", "/api/me", "").Body.String(), &got)
		return got.Settings.SendHour, got.Settings.TimeZone
	}
	if h, z := me(); h != 7 || z != "America/Los_Angeles" {
		t.Fatalf("defaults = %d %s", h, z)
	}
	patch := func(body string) *httptest.ResponseRecorder { return hn.as(alice, "PATCH", "/api/settings", body) }
	// Only one field: accepted, changes only that field.
	rec := patch(`{"send_hour":0}`)
	hn.wantStatus(rec, 200, "")
	if !strings.Contains(rec.Body.String(), `"send_hour":0`) || !strings.Contains(rec.Body.String(), `"time_zone":"America/Los_Angeles"`) {
		t.Fatalf("hour-only patch = %s", rec.Body.String())
	}
	hn.wantStatus(patch(`{"send_hour":23}`), 200, "")
	rec = patch(`{"time_zone":" Asia/Tokyo "}`)
	hn.wantStatus(rec, 200, "")
	if h, z := me(); h != 23 || z != "Asia/Tokyo" {
		t.Fatalf("after zone-only patch = %d %s (%s)", h, z, rec.Body.String())
	}
	// Other settings alone leave both unchanged, and null counts as absent.
	hn.wantStatus(patch(`{"default_offsets":[1]}`), 200, "")
	hn.wantStatus(patch(`{"list_view":"name","send_hour":null,"time_zone":null}`), 200, "")
	if h, z := me(); h != 23 || z != "Asia/Tokyo" {
		t.Fatalf("unrelated patches changed hour/zone: %d %s", h, z)
	}
	hn.wantStatus(patch(`{"send_hour":null}`), 400, "empty")
	for body, code := range map[string]string{
		`{"send_hour":24}`: "invalid_hour", `{"send_hour":-1}`: "invalid_hour", `{"send_hour":"7"}`: "invalid_hour",
		`{"send_hour":7.5}`: "invalid_hour", `{"send_hour":true}`: "invalid_hour",
		`{"time_zone":""}`: "invalid_zone", `{"time_zone":"Local"}`: "invalid_zone", `{"time_zone":"Mars/Phobos"}`: "invalid_zone",
		`{"time_zone":5}`: "invalid_zone", `{"time_zone":"america/los_angeles"}`: "invalid_zone",
		`{"start_tab":"nope","send_hour":99}`:                "invalid_setting",
		`{"send_hour":"7","time_zone":5}`:                    "invalid_hour",
		`{"time_zone":5,"send_hour":"7"}`:                    "invalid_zone",
		`{"send_hour":"7","time_zone":"Mars/Phobos"}`:        "invalid_hour",
		`{"send_hour":99,"time_zone":"Mars/Phobos"}`:         "invalid_hour",
		`{"list_view":"name","send_hour":3,"time_zone":"x"}`: "invalid_zone",
	} {
		hn.wantStatus(patch(body), 400, code)
	}
	// An oversized body is 413 too_large, also without a Content-Length (the handler's own read cap).
	huge := `{"time_zone":"` + strings.Repeat("a", 5000) + `"}`
	hn.wantStatus(patch(huge), 413, "too_large")
	chunked := hn.do(req{method: "PATCH", path: "/api/settings", json: true, chunked: true, body: huge,
		header: map[string]string{"X-Test-Email": alice}})
	hn.wantStatus(chunked, 413, "too_large")
	if h, z := me(); h != 23 || z != "Asia/Tokyo" {
		t.Fatalf("rejected patches changed hour/zone: %d %s", h, z)
	}
	if body := hn.as(alice, "GET", "/api/me", "").Body.String(); !strings.Contains(body, `"list_view":"name"`) {
		t.Fatalf("rejected patches changed list_view: %s", body)
	}
}

func TestLimits(t *testing.T) {
	hn := newHarness(t)
	for i := 0; i < 500; i++ {
		hn.create(alice, sam)
	}
	hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", sam), 409, "too_many_birthdays")
	hn.create(bob, sam) // the cap is per owner

	b := hn.create(bob, sam)
	for i := 0; i < 20; i++ {
		hn.share(bob, b.ID, fmt.Sprintf("p%d@example.test", i))
	}
	hn.wantStatus(hn.as(bob, "POST", fmt.Sprintf("/api/birthdays/%d/shares", b.ID), `{"email":"extra@example.test"}`), 409, "too_many_shares")
	hn.wantStatus(hn.as(bob, "POST", fmt.Sprintf("/api/birthdays/%d/shares", b.ID), `{"email":"p3@example.test"}`), 200, "") // existing is not an extra

	for i := 0; i < 50; i++ {
		hn.addGift(bob, b.ID, fmt.Sprintf("idea %d", i), false)
	}
	hn.wantStatus(hn.as(bob, "POST", fmt.Sprintf("/api/birthdays/%d/gifts", b.ID), `{"text":"one more"}`), 409, "too_many_gifts")
	// The gift cap is per author (and per birthday).
	hn.addGift(bob, hn.create(bob, sam).ID, "elsewhere", false)
	hn.wantStatus(hn.as(bob, "POST", fmt.Sprintf("/api/birthdays/%d/gifts", b.ID), `{"text":"still full"}`), 409, "too_many_gifts")
}

func TestGiftValidation(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	path := fmt.Sprintf("/api/birthdays/%d/gifts", b.ID)
	for _, body := range []string{`{"text":""}`, `{"text":"   "}`, `{"text":"` + strings.Repeat("x", 201) + `"}`, `{"text":"a\u0000b"}`, `{}`, `nope`} {
		hn.wantStatus(hn.as(alice, "POST", path, body), 400, "invalid_text")
	}
	g := hn.addGift(alice, b.ID, strings.Repeat("é", 200), false) // 200 runes (400 bytes) is the limit, not the byte count
	if g.Shared || !g.Mine || g.AuthorEmail != alice {
		t.Fatalf("gift = %+v", g)
	}
	rec := hn.as(alice, "POST", path, `{"text":"  trimmed  "}`)
	hn.wantStatus(rec, 201, "")
	if !strings.Contains(rec.Body.String(), `"text":"trimmed"`) {
		t.Fatalf("gift text not trimmed: %s", rec.Body.String())
	}
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/gifts/%d", g.ID), `{}`), 204, "")
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/gifts/%d", g.ID), `{}`), 404, "not_found")
}

func TestListBirthdaysLabelsOwnedAndShared(t *testing.T) {
	hn := newHarness(t)
	own := hn.create(bob, `{"name":"Mine","month":1,"day":2,"remind":true}`)
	theirs := hn.create(alice, sam)
	hn.share(alice, theirs.ID, bob)
	rec := hn.as(bob, "GET", "/api/birthdays", "")
	var list struct{ Birthdays []bday }
	decode(t, rec.Body.String(), &list)
	if len(list.Birthdays) != 2 {
		t.Fatalf("list = %s", rec.Body.String())
	}
	seen := map[int64]bool{}
	defer func() {
		if !seen[own.ID] || !seen[theirs.ID] {
			t.Errorf("rows seen %v, want both %d and %d", seen, own.ID, theirs.ID)
		}
	}()
	for _, b := range list.Birthdays {
		seen[b.ID] = true
		switch b.ID {
		case own.ID:
			if !b.IsMine || b.OwnerEmail != bob || !slices.Equal(b.ReminderOffsets, []int16{14, 7, 1}) {
				t.Errorf("owned row %+v", b)
			}
		case theirs.ID:
			if b.IsMine || b.OwnerEmail != alice || b.ReminderOffsets == nil || len(b.ReminderOffsets) != 0 {
				t.Errorf("shared row %+v", b)
			}
		}
	}
	if !strings.Contains(rec.Body.String(), `"reminder_offsets":[]`) {
		t.Fatalf("reminder_offsets must be [] not null: %s", rec.Body.String())
	}
}
