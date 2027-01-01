package app

// The role matrix: one test walks the real router, so a route cannot ship without a decision.
//
// To add a route (every later step that registers one must do this):
//   - a trip-scoped route (its pattern has {tripID}) gets a row in matrixRows, answering for owner, editor, viewer, an
//     unknown role, a stranger and an editor on a draft;
//   - any other route gets an entry in routeAllowlist with a one-line reason (the future MCP path is added there by its step).

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// wantResp is one persona's expected answer; code "" means a success (no error key in the body).
type wantResp struct {
	status int
	code   string
}

type persona struct {
	name  string
	email string
	draft bool // the request targets the seeded draft trip instead of the active one
}

var matrixPersonas = []persona{
	{"owner", pOwner, false},
	{"editor", pEditor, false},
	{"viewer", pViewer, false},
	{"odd", pOdd, false},
	{"stranger", pStranger, false},
	{"draft editor", pEditor, true},
}

type matrixIDs struct{ trip, draft, typ, item, item2, choice, idea, option, todo int64 }

// matrixRow is the contract of one trip-scoped route.
type matrixRow struct {
	method, pattern string
	body            func(matrixIDs) string
	want            map[string]wantResp // keyed by persona name
}

// wants builds the usual answer set: owner always succeeds with ok; editor and viewer succeed or are role_denied; an
// unknown role is role_denied; a stranger and an editor on a draft are told the trip does not exist.
func wants(ok int, editor, viewer bool) map[string]wantResp {
	denied := wantResp{403, "role_denied"}
	gone := wantResp{404, "trip_not_found"}
	m := map[string]wantResp{"owner": {ok, ""}, "odd": denied, "stranger": gone, "draft editor": gone}
	m["editor"], m["viewer"] = denied, denied
	if editor {
		m["editor"] = wantResp{ok, ""}
	}
	if viewer {
		m["viewer"] = wantResp{ok, ""}
	}
	return m
}

func constBody(s string) func(matrixIDs) string { return func(matrixIDs) string { return s } }

const (
	matrixTripBody = `{"name":"Long","start_date":"2027-03-01","end_date":"2027-03-10","time_zone":"Europe/Lisbon","version":1}`
	versionBody    = `{"version":1}`
)

func matrixRows() []matrixRow {
	itemBody := body(food(), "version", 1)
	return []matrixRow{
		{"GET", "/api/trips/{tripID}", nil, wants(200, true, true)},
		{"GET", "/api/trips/{tripID}/view", nil, wants(200, true, true)},
		{"PUT", "/api/trips/{tripID}", constBody(matrixTripBody), wants(200, true, false)},
		{"DELETE", "/api/trips/{tripID}", constBody(versionBody), wants(204, false, false)},
		{"POST", "/api/trips/{tripID}/members", constBody(`{"email":"new@x.y"}`), wants(201, false, false)},
		{"PUT", "/api/trips/{tripID}/members", constBody(`{"email":"viewer@x.y","role":"editor"}`), wants(200, false, false)},
		{"DELETE", "/api/trips/{tripID}/members", constBody(`{"email":"viewer@x.y"}`), wants(200, false, false)},
		{"GET", "/api/trips/{tripID}/types", nil, wants(200, true, true)},
		{"POST", "/api/trips/{tripID}/types", constBody(typeGoodBody), wants(201, true, false)},
		{"PUT", "/api/trips/{tripID}/types/{typeID}", constBody(typeGoodBody), wants(200, true, false)},
		{"DELETE", "/api/trips/{tripID}/types/{typeID}", constBody(versionBody), wants(204, true, false)},
		{"GET", "/api/trips/{tripID}/items", nil, wants(200, true, true)},
		{"POST", "/api/trips/{tripID}/items", constBody(body(food())), wants(201, true, false)},
		{"PUT", "/api/trips/{tripID}/items/{itemID}", constBody(itemBody), wants(200, true, false)},
		{"DELETE", "/api/trips/{tripID}/items/{itemID}", constBody(versionBody), wants(204, true, false)},
		// Any member may add an idea; changing one needs authorship or the edit right, and the seeded idea is the owner's.
		{"POST", "/api/trips/{tripID}/ideas", constBody(body(ideaBase())), wants(201, true, true)},
		{"PUT", "/api/trips/{tripID}/ideas/{ideaID}", constBody(body(ideaBase(), "version", 1)), wants(200, true, false)},
		{"DELETE", "/api/trips/{tripID}/ideas/{ideaID}", constBody(versionBody), wants(204, true, false)},
		// Conversion and Undo need the edit-plan right: a viewer is role_denied even on its own idea. The seeded item carries
		// a conversion record at its current version, so Undo succeeds for the roles that may.
		{"POST", "/api/trips/{tripID}/ideas/{ideaID}/add-to-plan", constBody(`{"version":1,"start_date":"2027-03-03"}`), wants(201, true, false)},
		{"POST", "/api/trips/{tripID}/items/{itemID}/undo-add-to-plan", constBody(`{}`), wants(200, true, false)},
		// Choices need the edit-plan right. POST groups the two seeded plans of 2027-03-02; PUT and DELETE act on the seeded
		// choice of two plans on 2027-03-05.
		{"POST", "/api/trips/{tripID}/choices", func(i matrixIDs) string { return fmt.Sprintf(`{"item_ids":[%d,%d]}`, i.item, i.item2) }, wants(201, true, false)},
		{"PUT", "/api/trips/{tripID}/choices/{choiceID}", func(i matrixIDs) string { return fmt.Sprintf(`{"version":1,"item_ids":[%d,%d]}`, i.item, i.item2) }, wants(200, true, false)},
		{"DELETE", "/api/trips/{tripID}/choices/{choiceID}", constBody(versionBody), wants(204, true, false)},
		// Saying "I'm in" is open to every member, viewers included; the target is an option of the seeded choice.
		{"PUT", "/api/trips/{tripID}/marks", func(i matrixIDs) string {
			return fmt.Sprintf(`{"kind":"option","id":%d,"in":true}`, i.option)
		}, wants(200, true, true)},
		// To-dos need the edit-plan right. The seeded to-do is at version 1 and assigned to the owner.
		{"POST", "/api/trips/{tripID}/todos", constBody(todoGoodBody), wants(201, true, false)},
		{"PUT", "/api/trips/{tripID}/todos/{todoID}", constBody(todoPutBody), wants(200, true, false)},
		{"DELETE", "/api/trips/{tripID}/todos/{todoID}", constBody(versionBody), wants(204, true, false)},
		// Ticking is open to every member, viewers included.
		{"PUT", "/api/trips/{tripID}/todos/{todoID}/done", constBody(`{"done":true,"op_id":"matrix-op"}`), wants(200, true, true)},
	}
}

// routeAllowlist names every walked route that is not trip-scoped, with the reason it has no role row. A key is
// "METHOD pattern", or "* pattern" for a route registered with Handle (any method).
var routeAllowlist = map[string]string{
	"GET /healthz":                  "liveness probe, answers before and without identity",
	"HEAD /healthz":                 "liveness probe, answers before and without identity",
	"* /_jobs/*":                    "job runner callbacks, authenticated by the platform's jobs handler",
	"* /*":                          "the embedded SPA and its fallback, no trip data",
	"GET /api/me":                   "the caller's own identity and settings, no trip data",
	"PATCH /api/settings":           "the caller's own settings, not trip-scoped",
	"GET /api/members":              "member search over everyone known to the app, not trip-scoped",
	"GET /api/trips":                "lists only the caller's own trips; membership filters the rows",
	"POST /api/trips":               "creates a trip owned by the caller; there is no trip to authorize against yet",
	"GET /api/notify/destinations":  "the caller's own notification destinations",
	"POST /api/notify/destinations": "the caller's own notification destinations",
	"POST /api/notify/destinations/{id}/check": "the caller's own notification destination",
	"POST /api/notify/destinations/{id}/test":  "the caller's own notification destination",
	"DELETE /api/notify/destinations/{id}":     "the caller's own notification destination",
	"POST /api/notify/ntfy":                    "the caller's own phone setup",
	"POST /api/notify/ntfy/reset":              "the caller's own phone setup",
	"POST /api/notify/ntfy/test":               "the caller's own phone setup",
}

// routeKey is how a walked route is named in rows and the allowlist.
func routeKey(method, pattern string) string { return method + " " + pattern }

// walkRoutes lists every METHOD pattern of the router; Handle-registered routes come back as "* pattern".
func walkRoutes(t *testing.T, h http.Handler) []string {
	t.Helper()
	routes, ok := h.(chi.Routes)
	if !ok {
		t.Fatalf("handler %T is not a chi router", h)
	}
	methods := map[string]map[string]bool{}
	err := chi.Walk(routes, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		if methods[route] == nil {
			methods[route] = map[string]bool{}
		}
		methods[route][method] = true
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for route, ms := range methods {
		// chi expands a Handle registration into one entry per method it knows; a route answering all of them is "any".
		if len(ms) >= handleAllMethods {
			got = append(got, routeKey("*", route))
			continue
		}
		for m := range ms {
			got = append(got, routeKey(m, route))
		}
	}
	sort.Strings(got)
	return got
}

// handleAllMethods is the fewest methods chi reports for a Handle-registered route (GET HEAD POST PUT PATCH DELETE
// OPTIONS CONNECT TRACE); no route here registers that many by hand.
const handleAllMethods = 9

// isTripScoped is true for a route that needs a role row.
func isTripScoped(key string) bool { return strings.Contains(key, "{tripID}") }

// routeProblems compares the walked routes with the rows and the allowlist and names every mismatch.
func routeProblems(walked []string, rows, allow map[string]bool) []string {
	var out []string
	seen := map[string]bool{}
	for _, k := range walked {
		seen[k] = true
		switch {
		case isTripScoped(k) && !rows[k]:
			out = append(out, "route "+k+" is trip-scoped and has no role row")
		case !isTripScoped(k) && !allow[k]:
			out = append(out, "route "+k+" has no allowlist entry")
		}
	}
	for k := range rows {
		if !seen[k] {
			out = append(out, "role row "+k+" matches no route")
		}
	}
	for k := range allow {
		if !seen[k] {
			out = append(out, "allowlist entry "+k+" matches no route")
		}
	}
	sort.Strings(out)
	return out
}

func TestRouteProblemsNamesEveryGap(t *testing.T) {
	r := chi.NewRouter()
	h := func(http.ResponseWriter, *http.Request) {}
	r.Get("/a/{tripID}", h)
	r.Post("/a/{tripID}", h)
	r.Get("/open", h)
	r.Handle("/*", http.HandlerFunc(h))
	walked := walkRoutes(t, r)
	rows := map[string]bool{"GET /a/{tripID}": true, "POST /a/{tripID}": true}
	allow := map[string]bool{"GET /open": true, "* /*": true}
	if got := routeProblems(walked, rows, allow); len(got) != 0 {
		t.Fatalf("a complete set reported %v", got)
	}
	cases := map[string]struct {
		rows, allow map[string]bool
		want        string
	}{
		"missing row":      {map[string]bool{"GET /a/{tripID}": true}, allow, "route POST /a/{tripID} is trip-scoped and has no role row"},
		"missing entry":    {rows, map[string]bool{"* /*": true}, "route GET /open has no allowlist entry"},
		"stale row":        {map[string]bool{"GET /a/{tripID}": true, "POST /a/{tripID}": true, "PUT /a/{tripID}": true}, allow, "role row PUT /a/{tripID} matches no route"},
		"stale entry":      {rows, map[string]bool{"GET /open": true, "* /*": true, "GET /gone": true}, "allowlist entry GET /gone matches no route"},
		"method not named": {map[string]bool{"GET /a/{tripID}": true}, allow, "POST"},
	}
	for name, c := range cases {
		got := strings.Join(routeProblems(walked, c.rows, c.allow), "\n")
		if !strings.Contains(got, c.want) {
			t.Errorf("%s: problems %q do not name %q", name, got, c.want)
		}
	}
}

func setOf(keys ...string) map[string]bool {
	m := map[string]bool{}
	for _, k := range keys {
		m[k] = true
	}
	return m
}

// seedMatrix seeds one active trip with a type and an item, plus a draft trip; seedTripDates adds the owner, editor,
// viewer and unknown-role members to both (the stranger is on neither). The draft editor's requests carry the active
// trip's type and item ids, which is fine: the trip check answers first.
func seedMatrix(hn *harness) matrixIDs {
	var ids matrixIDs
	ids.trip = seedLong(hn.store)
	ids.draft = seedTripDates(hn.store, "draft", "2027-03-01", "2027-03-10", "Europe/Lisbon")
	ids.typ = seedType(hn.store, ids.trip, "Sauna", 1)
	ids.item = seedFood(hn.store, ids.trip, "Dinner", "2027-03-02", 1)
	ids.item2 = seedFood(hn.store, ids.trip, "Lunch", "2027-03-02", 1)
	ids.option = seedFood(hn.store, ids.trip, "Tour A", "2027-03-05", 1)
	ids.choice = hn.store.seedChoice(db.Choice{TripID: ids.trip}, ids.option, seedFood(hn.store, ids.trip, "Tour B", "2027-03-05", 1))
	ids.idea = seedIdeaBy(hn.store, ids.trip, pOwner, "Tapas")
	ids.todo = hn.store.seedTodo(db.Todo{TripID: ids.trip, Title: "Book", StartDate: dateOf("2027-03-01")}, pOwner)
	hn.store.seedConversion(db.IdeaConversion{ItemID: ids.item, TripID: ids.trip, ItemVersion: 1, IdeaID: 9000, IdeaVersion: 1,
		Type: "food", Title: "Tapas", WasAnytime: true})
	return ids
}

func fillPath(pattern string, trip int64, ids matrixIDs) string {
	return strings.NewReplacer("{tripID}", fmt.Sprint(trip), "{typeID}", fmt.Sprint(ids.typ), "{itemID}", fmt.Sprint(ids.item), "{ideaID}", fmt.Sprint(ids.idea), "{choiceID}", fmt.Sprint(ids.choice), "{todoID}", fmt.Sprint(ids.todo)).Replace(pattern)
}

func errorCode(t *testing.T, label, body string) string {
	t.Helper()
	var got struct {
		Error string `json:"error"`
	}
	if body == "" { // a 204 has no body
		return ""
	}
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("%s: body is not JSON: %q", label, body)
	}
	return got.Error
}

func TestRoleMatrixCoversEveryRoute(t *testing.T) {
	rows := matrixRows()
	rowKeys, allowKeys := map[string]bool{}, map[string]bool{}
	for _, r := range rows {
		rowKeys[routeKey(r.method, r.pattern)] = true
	}
	for k := range routeAllowlist {
		allowKeys[k] = true
	}
	hn := newHarnessWith(t, notifsOn)
	walked := walkRoutes(t, hn.h)
	if problems := routeProblems(walked, rowKeys, allowKeys); len(problems) != 0 {
		t.Fatal(strings.Join(problems, "\n"))
	}
	if len(rowKeys) != len(rows) {
		t.Fatal("two role rows name the same route")
	}
}

func TestRoleMatrixAnswers(t *testing.T) {
	for _, row := range matrixRows() {
		for _, p := range matrixPersonas {
			want, ok := row.want[p.name]
			if !ok {
				t.Fatalf("%s %s has no answer for %s", row.method, row.pattern, p.name)
			}
			hn := newHarnessWith(t, notifsOn)
			ids := seedMatrix(hn)
			trip := ids.trip
			if p.draft {
				trip = ids.draft
			}
			b := ""
			if row.body != nil {
				b = row.body(ids)
			}
			label := fmt.Sprintf("%s %s as %s", row.method, row.pattern, p.name)
			rec := hn.as(p.email, req{method: row.method, path: fillPath(row.pattern, trip, ids), body: b})
			if rec.Code != want.status {
				t.Errorf("%s = %d %q, want %d %q", label, rec.Code, rec.Body.String(), want.status, want.code)
				continue
			}
			if got := errorCode(t, label, rec.Body.String()); got != want.code {
				t.Errorf("%s error code %q, want %q (body %q)", label, got, want.code, rec.Body.String())
			}
		}
	}
}

// A stranger, an editor on a draft and anyone asking for a trip id that does not exist get the same bytes.
func TestRoleMatrixHidesTripsByteIdentically(t *testing.T) {
	const missing = 987654
	for _, row := range matrixRows() {
		var bodies []string
		for _, c := range []struct {
			who   string
			trip  func(matrixIDs) int64
			label string
		}{
			{pStranger, func(i matrixIDs) int64 { return i.trip }, "stranger"},
			{pEditor, func(i matrixIDs) int64 { return i.draft }, "draft editor"},
			{pOwner, func(matrixIDs) int64 { return missing }, "missing trip"},
		} {
			hn := newHarnessWith(t, notifsOn)
			ids := seedMatrix(hn)
			b := ""
			if row.body != nil {
				b = row.body(ids)
			}
			rec := hn.as(c.who, req{method: row.method, path: fillPath(row.pattern, c.trip(ids), ids), body: b})
			wantCode(t, fmt.Sprintf("%s %s %s", row.method, row.pattern, c.label), rec, 404, "trip_not_found")
			bodies = append(bodies, rec.Body.String())
		}
		if !(bodies[0] == bodies[1] && bodies[1] == bodies[2]) {
			t.Errorf("%s %s hides a trip with different bytes: %q", row.method, row.pattern, bodies)
		}
	}
}

// Every walked /api route answers 401 unauthenticated with no identity and has no effect.
func TestEveryWalkedAPIRouteIs401WithoutIdentity(t *testing.T) {
	hn := newHarnessWith(t, notifsOn)
	ids := seedMatrix(hn)
	before := snapshot(hn.store)
	for _, k := range walkRoutes(t, hn.h) {
		method, pattern, _ := strings.Cut(k, " ")
		if !strings.HasPrefix(pattern, "/api/") {
			continue
		}
		path := fillPath(pattern, ids.trip, ids)
		path = strings.ReplaceAll(path, "{id}", "1")
		rec := hn.do(req{method: method, path: path, noAuth: true, json: true, body: `{"email":"n@x.y"}`})
		if rec.Code != 401 || !bytes.Contains(rec.Body.Bytes(), []byte(`"unauthenticated"`)) {
			t.Errorf("%s = %d %q, want 401 unauthenticated", k, rec.Code, rec.Body.String())
		}
	}
	if snapshot(hn.store) != before || len(hn.queue.calls) != 0 {
		t.Fatal("an unauthenticated request had an effect")
	}
}
