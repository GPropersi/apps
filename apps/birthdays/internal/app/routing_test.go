package app

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// The routing rules API: stored per viewer and read by the send path.

func kindRoutingPath(id int64) string { return fmt.Sprintf("/api/kinds/%d/routing", id) }
func dateRoutingPath(id int64) string { return fmt.Sprintf("/api/birthdays/%d/routing", id) }

type ruleView struct {
	KindRules []struct {
		KindID         int64   `json:"kind_id"`
		Ntfy           string  `json:"ntfy"`
		DestinationIDs []int64 `json:"destination_ids"`
	} `json:"kind_rules"`
	DateRules []struct {
		BirthdayID     int64   `json:"birthday_id"`
		Ntfy           string  `json:"ntfy"`
		DestinationIDs []int64 `json:"destination_ids"`
	} `json:"date_rules"`
	SetupURL *string `json:"setup_url"`
}

// routing is the viewer's GET /api/routing.
func (hn *harness) routing(email string) ruleView {
	hn.t.Helper()
	rec := hn.as(email, "GET", "/api/routing", "")
	hn.wantStatus(rec, 200, "")
	return hn.parseView(rec)
}

func (hn *harness) parseView(rec *httptest.ResponseRecorder) ruleView {
	hn.t.Helper()
	var v ruleView
	decode(hn.t, rec.Body.String(), &v)
	return v
}

// wantNoRules asserts nothing is stored for anyone.
func (hn *harness) wantNoRules() {
	hn.t.Helper()
	if len(hn.store.kindRoutes) != 0 || len(hn.store.dateRoutes) != 0 {
		hn.t.Errorf("stored rules: %v %v", hn.store.kindRoutes, hn.store.dateRoutes)
	}
}

// seedUser makes the user exist.
func (hn *harness) seedUser(email string) int64 {
	hn.t.Helper()
	hn.wantStatus(hn.as(email, "GET", "/api/me", ""), 200, "")
	return hn.uid(email)
}

// seedDests gives the user destinations with these local ids.
func (hn *harness) seedDests(email string, ids ...int64) {
	hn.t.Helper()
	uid := hn.seedUser(email)
	for _, id := range ids {
		hn.store.dests = append(hn.store.dests, fDest{ID: id, UserID: uid, NotifsID: id + 5000, Kind: "discord", Label: "d", Hint: "abc"})
	}
}

func ruleBodyJSON(ntfy string, ids ...int64) string {
	b, _ := json.Marshal(map[string]any{"ntfy": ntfy, "destination_ids": append([]int64{}, ids...)})
	return string(b)
}

func idRange(from, n int64) string {
	parts := make([]string, 0, n)
	for i := int64(0); i < n; i++ {
		parts = append(parts, fmt.Sprint(from+i))
	}
	return strings.Join(parts, ",")
}

func TestRuleValidationOnBothEndpoints(t *testing.T) {
	cases := []struct {
		name, body string
		status     int
		code       string
	}{
		{"valid", `{"ntfy":"main","destination_ids":[101]}`, 200, ""},
		{"empty ids with off", `{"ntfy":"off","destination_ids":[]}`, 200, ""},
		{"own", `{"ntfy":"own","destination_ids":[]}`, 200, ""},
		{"10 ids", `{"ntfy":"main","destination_ids":[` + idRange(101, 10) + `]}`, 200, ""},
		{"11 ids", `{"ntfy":"main","destination_ids":[` + idRange(101, 11) + `]}`, 400, "invalid_rule"},
		{"11 with a duplicate is 10", `{"ntfy":"main","destination_ids":[` + idRange(101, 10) + `,101]}`, 200, ""},
		{"empty body", ``, 400, "invalid_rule"},
		{"null body", `null`, 400, "invalid_rule"},
		{"array body", `[1]`, 400, "invalid_rule"},
		{"string body", `"main"`, 400, "invalid_rule"},
		{"malformed", `{"ntfy":"main",`, 400, "invalid_rule"},
		{"empty object", `{}`, 400, "invalid_rule"},
		{"missing ntfy", `{"destination_ids":[]}`, 400, "invalid_rule"},
		{"null ntfy", `{"ntfy":null,"destination_ids":[]}`, 400, "invalid_rule"},
		{"unknown ntfy", `{"ntfy":"all","destination_ids":[]}`, 400, "invalid_rule"},
		{"upper-case ntfy", `{"ntfy":"OFF","destination_ids":[]}`, 400, "invalid_rule"},
		{"empty ntfy", `{"ntfy":"","destination_ids":[]}`, 400, "invalid_rule"},
		{"number ntfy", `{"ntfy":1,"destination_ids":[]}`, 400, "invalid_rule"},
		{"missing ids", `{"ntfy":"main"}`, 400, "invalid_rule"},
		{"null ids", `{"ntfy":"main","destination_ids":null}`, 400, "invalid_rule"},
		{"string ids", `{"ntfy":"main","destination_ids":"101"}`, 400, "invalid_rule"},
		{"object ids", `{"ntfy":"main","destination_ids":{}}`, 400, "invalid_rule"},
		{"string element", `{"ntfy":"main","destination_ids":["101"]}`, 400, "invalid_rule"},
		{"float element", `{"ntfy":"main","destination_ids":[1.5]}`, 400, "invalid_rule"},
		{"null element", `{"ntfy":"main","destination_ids":[null]}`, 400, "invalid_rule"},
		{"bool element", `{"ntfy":"main","destination_ids":[true]}`, 400, "invalid_rule"},
		{"zero element", `{"ntfy":"main","destination_ids":[0]}`, 400, "invalid_rule"},
		{"negative element", `{"ntfy":"main","destination_ids":[-1]}`, 400, "invalid_rule"},
		{"overflow element", `{"ntfy":"main","destination_ids":[99999999999999999999]}`, 400, "invalid_rule"},
		{"nested element", `{"ntfy":"main","destination_ids":[[101]]}`, 400, "invalid_rule"},
	}
	for _, path := range []string{"kind", "date"} {
		for _, c := range cases {
			hn := newHarness(t)
			hn.seedDests(alice, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111)
			d := hn.create(alice, sam)
			p := kindRoutingPath(kindBirthdayID)
			if path == "date" {
				p = dateRoutingPath(d.ID)
			}
			rec := hn.as(alice, "PUT", p, c.body)
			if rec.Code != c.status {
				t.Errorf("%s %s: %d %s, want %d %s", path, c.name, rec.Code, rec.Body.String(), c.status, c.code)
				continue
			}
			hn.wantStatus(rec, c.status, c.code)
			stored := len(hn.store.kindRoutes) + len(hn.store.dateRoutes)
			if (c.status == 200) != (stored == 1) {
				t.Errorf("%s %s: stored %d rules for status %d", path, c.name, stored, c.status)
			}
		}
	}
}

func TestRuleIDsAreDedupedSortedAndEchoed(t *testing.T) {
	hn := newHarness(t)
	hn.seedDests(alice, 101, 102, 103)
	rec := hn.as(alice, "PUT", kindRoutingPath(kindBirthdayID), `{"ntfy":"main","destination_ids":[103,101,103]}`)
	hn.wantStatus(rec, 200, "")
	v := hn.parseView(rec)
	if len(v.KindRules) != 1 || !slices.Equal(v.KindRules[0].DestinationIDs, []int64{101, 103}) || v.KindRules[0].Ntfy != "main" {
		t.Errorf("view = %+v", v.KindRules)
	}
	// An empty list is an empty array, never null.
	hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(kindAnniversaryID), `{"ntfy":"off","destination_ids":[]}`), 200, "")
	if body := hn.as(alice, "GET", "/api/routing", "").Body.String(); !strings.Contains(body, `"destination_ids":[]`) {
		t.Errorf("routing body = %s", body)
	}
	if got := hn.routing(alice); len(got.KindRules) != 2 || got.KindRules[0].KindID != kindBirthdayID || got.KindRules[1].KindID != kindAnniversaryID {
		t.Errorf("kind rules not ordered by kind id: %+v", got.KindRules)
	}
	// A later PUT replaces the rule.
	hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(kindBirthdayID), `{"ntfy":"off","destination_ids":[]}`), 200, "")
	if got := hn.routing(alice); len(got.KindRules) != 2 || got.KindRules[0].Ntfy != "off" || len(got.KindRules[0].DestinationIDs) != 0 {
		t.Errorf("replaced rule = %+v", got.KindRules)
	}
}

func TestRuleOtherKindsIsRoutableAndBuiltinGuardIsNotUsed(t *testing.T) {
	hn := newHarness(t)
	hn.seedUser(alice)
	for _, id := range []int64{kindBirthdayID, kindAnniversaryID, kindOtherID} {
		hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(id), ruleBodyJSON("off")), 200, "")
		hn.wantStatus(hn.as(alice, "DELETE", kindRoutingPath(id), ""), 204, "")
	}
	hn.wantNoRules()
}

func TestRuleForeignAndMissingTargetsAnswer404(t *testing.T) {
	hn := newHarness(t)
	hn.seedDests(alice, 101)
	hn.seedDests(bob, 201)
	bobKind := hn.mkKind(bob, "Cats", 0)
	own := hn.create(alice, sam)
	hidden := hn.create(bob, sam)
	shared := hn.sharedDate(alice)

	cases := []struct {
		name, method, path, body string
		status                   int
		code                     string
	}{
		{"foreign destination, kind rule", "PUT", kindRoutingPath(kindBirthdayID), ruleBodyJSON("main", 201), 404, "destination_not_found"},
		{"foreign destination, date rule", "PUT", dateRoutingPath(own.ID), ruleBodyJSON("main", 201), 404, "destination_not_found"},
		{"foreign destination on a shared date", "PUT", dateRoutingPath(shared.ID), ruleBodyJSON("main", 201), 404, "destination_not_found"},
		{"one foreign among own", "PUT", kindRoutingPath(kindBirthdayID), ruleBodyJSON("main", 101, 201), 404, "destination_not_found"},
		{"missing destination", "PUT", kindRoutingPath(kindBirthdayID), ruleBodyJSON("main", 9999), 404, "destination_not_found"},
		{"foreign kind, own topic", "PUT", kindRoutingPath(bobKind.ID), ruleBodyJSON("own"), 404, "kind_not_found"},
		{"foreign kind, off", "PUT", kindRoutingPath(bobKind.ID), ruleBodyJSON("off"), 404, "kind_not_found"},
		{"foreign kind delete", "DELETE", kindRoutingPath(bobKind.ID), "", 404, "kind_not_found"},
		{"missing kind", "PUT", kindRoutingPath(9999), ruleBodyJSON("main"), 404, "kind_not_found"},
		{"missing kind delete", "DELETE", kindRoutingPath(9999), "", 404, "kind_not_found"},
		{"non-numeric kind", "PUT", "/api/kinds/abc/routing", ruleBodyJSON("main"), 404, "kind_not_found"},
		{"zero kind", "PUT", kindRoutingPath(0), ruleBodyJSON("main"), 404, "kind_not_found"},
		{"foreign kind with a bad body: body first", "PUT", kindRoutingPath(bobKind.ID), `{}`, 400, "invalid_rule"},
		{"foreign kind with a foreign destination: kind first", "PUT", kindRoutingPath(bobKind.ID), ruleBodyJSON("main", 201), 404, "kind_not_found"},
		{"hidden date", "PUT", dateRoutingPath(hidden.ID), ruleBodyJSON("main"), 404, "not_found"},
		{"hidden date delete", "DELETE", dateRoutingPath(hidden.ID), "", 404, "not_found"},
		{"missing date", "PUT", dateRoutingPath(9999), ruleBodyJSON("main"), 404, "not_found"},
		{"missing date delete", "DELETE", dateRoutingPath(9999), "", 404, "not_found"},
		{"non-numeric date", "PUT", "/api/birthdays/abc/routing", ruleBodyJSON("main"), 404, "not_found"},
		{"hidden date with a foreign destination: date first", "PUT", dateRoutingPath(hidden.ID), ruleBodyJSON("main", 201), 404, "not_found"},
		{"hidden date with a bad body: body first", "PUT", dateRoutingPath(hidden.ID), `{}`, 400, "invalid_rule"},
	}
	for _, c := range cases {
		rec := hn.as(alice, c.method, c.path, c.body)
		if rec.Code != c.status {
			t.Errorf("%s: %d %s, want %d %s", c.name, rec.Code, rec.Body.String(), c.status, c.code)
			continue
		}
		hn.wantStatus(rec, c.status, c.code)
	}
	hn.wantNoRules()

	// The single-date re-file, re-asserted: a foreign target is 404 kind_not_found.
	hn.wantStatus(hn.refile(alice, shared.ID, bobKind.ID), 404, "kind_not_found")
	if len(hn.store.overrides) != 0 {
		t.Errorf("overrides: %v", hn.store.overrides)
	}
	// A rule on a kind or date is also 404 for another viewer's destinations after a legitimate write by the owner.
	hn.wantStatus(hn.as(bob, "PUT", kindRoutingPath(bobKind.ID), ruleBodyJSON("own", 201)), 200, "")
	hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(bobKind.ID), ruleBodyJSON("own", 101)), 404, "kind_not_found")
}

func TestRulesArePerViewer(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice, carol)
	hn.seedDests(alice, 101, 102)
	hn.seedDests(carol, 301)
	hn.wantStatus(hn.as(alice, "PUT", dateRoutingPath(d.ID), ruleBodyJSON("own", 102, 101)), 200, "")
	hn.wantStatus(hn.as(carol, "PUT", dateRoutingPath(d.ID), ruleBodyJSON("off", 301)), 200, "")
	hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(kindBirthdayID), ruleBodyJSON("main")), 200, "")
	hn.wantStatus(hn.as(bob, "PUT", dateRoutingPath(d.ID), ruleBodyJSON("main")), 200, "")

	a, c, b := hn.routing(alice), hn.routing(carol), hn.routing(bob)
	if len(a.DateRules) != 1 || a.DateRules[0].Ntfy != "own" || !slices.Equal(a.DateRules[0].DestinationIDs, []int64{101, 102}) || len(a.KindRules) != 1 {
		t.Errorf("alice = %+v", a)
	}
	if len(c.DateRules) != 1 || c.DateRules[0].Ntfy != "off" || !slices.Equal(c.DateRules[0].DestinationIDs, []int64{301}) || len(c.KindRules) != 0 {
		t.Errorf("carol = %+v", c)
	}
	if len(b.DateRules) != 1 || b.DateRules[0].Ntfy != "main" || len(b.KindRules) != 0 {
		t.Errorf("bob = %+v", b)
	}
	// A clear touches only the caller's row.
	hn.wantStatus(hn.as(alice, "DELETE", dateRoutingPath(d.ID), ""), 204, "")
	if got := hn.routing(carol); len(got.DateRules) != 1 {
		t.Errorf("carol lost her rule: %+v", got)
	}
	if got := hn.routing(alice); len(got.DateRules) != 0 || len(got.KindRules) != 1 {
		t.Errorf("alice after clear = %+v", got)
	}
	if len(hn.store.dateRoutes) != 2 {
		t.Errorf("date routes = %v", hn.store.dateRoutes)
	}
}

func TestRuleClearsRestoreNoRule(t *testing.T) {
	hn := newHarness(t)
	hn.seedDests(alice, 101)
	d := hn.create(alice, sam)
	pets := hn.mkKind(alice, "Pets", 0)
	for _, p := range []string{kindRoutingPath(pets.ID), dateRoutingPath(d.ID)} {
		hn.wantStatus(hn.as(alice, "DELETE", p, ""), 204, "") // nothing stored yet
		hn.wantStatus(hn.as(alice, "PUT", p, ruleBodyJSON("main", 101)), 200, "")
		if got := hn.routing(alice); len(got.KindRules)+len(got.DateRules) != 1 {
			t.Errorf("after write %s = %+v", p, got)
		}
		hn.wantStatus(hn.as(alice, "DELETE", p, ""), 204, "")
		hn.wantStatus(hn.as(alice, "DELETE", p, ""), 204, "")
		if got := hn.routing(alice); len(got.KindRules)+len(got.DateRules) != 0 {
			t.Errorf("after clear %s = %+v", p, got)
		}
	}
	hn.wantNoRules()
	// The empty view lists arrays, not null.
	body := hn.as(alice, "GET", "/api/routing", "").Body.String()
	if !strings.Contains(body, `"kind_rules":[]`) || !strings.Contains(body, `"date_rules":[]`) {
		t.Errorf("empty view = %s", body)
	}
}

func TestOwnTopicRuleWithoutNtfyIsStoredAndSetupURLIsNull(t *testing.T) {
	hn := newHarness(t)
	d := hn.create(alice, sam)
	rec := hn.as(alice, "PUT", kindRoutingPath(kindBirthdayID), ruleBodyJSON("own"))
	hn.wantStatus(rec, 200, "")
	if v := hn.parseView(rec); v.SetupURL != nil || len(v.KindRules) != 1 || v.KindRules[0].Ntfy != "own" {
		t.Errorf("kind own-topic view = %+v", v)
	}
	rec = hn.as(alice, "PUT", dateRoutingPath(d.ID), ruleBodyJSON("own"))
	hn.wantStatus(rec, 200, "")
	if v := hn.parseView(rec); v.SetupURL != nil || len(v.DateRules) != 1 {
		t.Errorf("date own-topic view = %+v", v)
	}
	if v := hn.routing(alice); v.SetupURL != nil {
		t.Errorf("setup_url = %v, want null", *v.SetupURL)
	}
	if len(hn.store.kindRoutes) != 1 || len(hn.store.dateRoutes) != 1 {
		t.Errorf("stored %v %v", hn.store.kindRoutes, hn.store.dateRoutes)
	}

	// With an ntfy id the same view carries the setup link.
	u := hn.store.users[alice]
	u.NtfyUserID = pgtype.Text{String: "nu1", Valid: true}
	hn.store.users[alice] = u
	if v := hn.routing(alice); v.SetupURL == nil || !strings.Contains(*v.SetupURL, "user=nu1") {
		t.Errorf("setup_url = %v", v.SetupURL)
	}
}

func TestKindDeleteRemovesItsRuleThroughTheAPI(t *testing.T) {
	hn := newHarness(t)
	pets := hn.mkKind(alice, "Pets", 0)
	keep := hn.mkKind(alice, "Keep", 0)
	hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(pets.ID), ruleBodyJSON("own")), 200, "")
	hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(keep.ID), ruleBodyJSON("off")), 200, "")
	hn.wantStatus(hn.as(alice, "DELETE", fmt.Sprintf("/api/kinds/%d", pets.ID), ``), 204, "")
	got := hn.routing(alice)
	if len(got.KindRules) != 1 || got.KindRules[0].KindID != keep.ID {
		t.Errorf("rules after kind delete = %+v", got.KindRules)
	}
}

func TestDateRuleLockOrderUserFirstPerRole(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice)
	var log []string
	hn.store.lockLog = &log
	hn.wantStatus(hn.as(alice, "PUT", dateRoutingPath(d.ID), ruleBodyJSON("main")), 200, "")
	want := []string{fmt.Sprintf("lock-user:%d", hn.uid(alice)), fmt.Sprintf("lock-shared:%d", d.ID)}
	if !slices.Equal(log, want) {
		t.Errorf("recipient lock order = %v, want %v", log, want)
	}
	log = nil
	hn.wantStatus(hn.as(bob, "PUT", dateRoutingPath(d.ID), ruleBodyJSON("main")), 200, "")
	want = []string{fmt.Sprintf("lock-user:%d", hn.uid(bob)), fmt.Sprintf("lock-shared:%d", d.ID)}
	if !slices.Equal(log, want) {
		t.Errorf("owner lock order = %v, want %v", log, want)
	}
	// A kind rule takes LockUser only.
	log = nil
	hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(kindBirthdayID), ruleBodyJSON("main")), 200, "")
	want = []string{fmt.Sprintf("lock-user:%d", hn.uid(alice))}
	if !slices.Equal(log, want) {
		t.Errorf("kind rule locks = %v, want %v", log, want)
	}
}

func TestUnshareRemovesRecipientDateRule(t *testing.T) {
	hn := newHarness(t)
	d := hn.sharedDate(alice, carol)
	hn.wantStatus(hn.as(alice, "PUT", dateRoutingPath(d.ID), ruleBodyJSON("main")), 200, "")
	hn.wantStatus(hn.as(carol, "PUT", dateRoutingPath(d.ID), ruleBodyJSON("off")), 200, "")
	hn.wantStatus(hn.as(bob, "DELETE", fmt.Sprintf("/api/birthdays/%d/shares", d.ID), `{"email":"`+alice+`"}`), 204, "")
	if got := hn.routing(alice); len(got.DateRules) != 0 {
		t.Errorf("alice still has %+v", got.DateRules)
	}
	if got := hn.routing(carol); len(got.DateRules) != 1 {
		t.Errorf("carol lost her rule: %+v", got.DateRules)
	}
}

func TestDateRuleVanishesBetweenCheckAndTx(t *testing.T) {
	deleteHook := func() *lockHook {
		return &lockHook{fn: func(tx *fakeStore, id int64) {
			tx.birthdays = slices.DeleteFunc(tx.birthdays, func(b fBirthday) bool { return b.ID == id })
		}}
	}
	t.Run("recipient unshared", func(t *testing.T) {
		hn := newHarness(t)
		d := hn.sharedDate(alice)
		hn.store.onLockShared = unshareHook()
		hn.wantStatus(hn.as(alice, "PUT", dateRoutingPath(d.ID), ruleBodyJSON("main")), 404, "not_found")
		hn.wantNoRules()
	})
	t.Run("recipient date deleted", func(t *testing.T) {
		hn := newHarness(t)
		d := hn.sharedDate(alice)
		hn.store.onLockShared = deleteHook()
		hn.wantStatus(hn.as(alice, "PUT", dateRoutingPath(d.ID), ruleBodyJSON("main")), 404, "not_found")
		hn.wantNoRules()
	})
	t.Run("owner date deleted", func(t *testing.T) {
		hn := newHarness(t)
		d := hn.create(alice, sam)
		hn.store.onLockShared = deleteHook()
		hn.wantStatus(hn.as(alice, "PUT", dateRoutingPath(d.ID), ruleBodyJSON("main")), 404, "not_found")
		hn.wantNoRules()
	})
	t.Run("share gone at the re-check, after the lock", func(t *testing.T) {
		hn := newHarness(t)
		d := hn.sharedDate(alice)
		hn.store.rereadGone = true
		hn.wantStatus(hn.as(alice, "PUT", dateRoutingPath(d.ID), ruleBodyJSON("main")), 404, "not_found")
		hn.wantNoRules()
	})
}

func TestRoutingRouteFailuresAre500(t *testing.T) {
	cases := []struct {
		name, method, path, body string
		set                      func(*fakeStore)
	}{
		{"count destinations, kind", "PUT", kindRoutingPath(kindBirthdayID), ruleBodyJSON("main", 101), func(s *fakeStore) { s.failCountDests = errBoom }},
		{"count destinations, date", "PUT", "DATE", ruleBodyJSON("main", 101), func(s *fakeStore) { s.failCountDests = errBoom }},
		{"upsert kind rule", "PUT", kindRoutingPath(kindBirthdayID), ruleBodyJSON("main"), func(s *fakeStore) { s.failUpsertKindRoute = errBoom }},
		{"upsert date rule", "PUT", "DATE", ruleBodyJSON("main"), func(s *fakeStore) { s.failUpsertDateRoute = errBoom }},
		{"list kind rules after a write", "PUT", kindRoutingPath(kindBirthdayID), ruleBodyJSON("main"), func(s *fakeStore) { s.failListKindRoutes = errBoom }},
		{"list date rules after a write", "PUT", "DATE", ruleBodyJSON("main"), func(s *fakeStore) { s.failListDateRoutes = errBoom }},
		{"delete kind rule", "DELETE", kindRoutingPath(kindBirthdayID), "", func(s *fakeStore) { s.failDeleteKindRoute = errBoom }},
		{"delete date rule", "DELETE", "DATE", "", func(s *fakeStore) { s.failDeleteDateRoute = errBoom }},
		{"get, kind rules", "GET", "/api/routing", "", func(s *fakeStore) { s.failListKindRoutes = errBoom }},
		{"get, date rules", "GET", "/api/routing", "", func(s *fakeStore) { s.failListDateRoutes = errBoom }},
	}
	for _, c := range cases {
		hn := newHarness(t)
		hn.seedDests(alice, 101)
		d := hn.create(alice, sam)
		path := c.path
		if path == "DATE" {
			path = dateRoutingPath(d.ID)
		}
		c.set(hn.store)
		hn.wantStatus(hn.as(alice, c.method, path, c.body), 500, "internal")
		if c.method != "GET" && (c.name == "count destinations, kind" || c.name == "count destinations, date" || strings.HasPrefix(c.name, "upsert")) {
			hn.wantNoRules()
		}
	}
}

// The same store drives the API and the reminder jobs: with no rules the send is today's envelope (baseline), and after an
// off kind rule is PUT through the API the same scan-and-send loop records skipped routed_off and sends nothing.
func TestStoredRulesDriveTheSend(t *testing.T) {
	hn := newHarness(t)
	uid := hn.seedUser(alice)
	u := hn.store.users[alice]
	u.NtfyUserID = pgtype.Text{String: "nu1", Valid: true}
	hn.store.users[alice] = u
	hn.store.dests = append(hn.store.dests,
		fDest{ID: 101, UserID: uid, NotifsID: 501, Kind: "discord", Label: "a", Hint: "abc"},
		fDest{ID: 102, UserID: uid, NotifsID: 502, Kind: "discord", Label: "b", Hint: "abc"})
	bid := int64(len(hn.store.birthdays) + 1)
	hn.store.birthdays = append(hn.store.birthdays, fBirthday{ID: bid, OwnerID: uid, Name: "Sam Rivera", Month: 11, Day: 21,
		Year: pgtype.Int2{Int16: 1995, Valid: true}})
	hn.store.reminders = append(hn.store.reminders, fReminder{BirthdayID: bid, UserID: uid, Offsets: []int16{1}})

	jobs := newJobs(hn.store) // the same store as the API harness
	sender := &fakeSender{}
	queue := &fakeQueue{}
	jobs.Notifs, jobs.Queue, jobs.Clock = sender, queue, laClock(t, 2026, 11, 20, 8)

	// run scans, then sends each queued job, and returns the queued keys and payloads and the sent envelopes.
	run := func() (keys []string, sent []platform.Message) {
		t.Helper()
		if err := jobs.ReminderScan(context.Background(), platform.JobRequest{}); err != nil {
			t.Fatal(err)
		}
		for i, c := range queue.calls {
			raw, err := json.Marshal(c.payload)
			if err != nil {
				t.Fatal(err)
			}
			keys = append(keys, c.key+" "+string(raw))
			qid := fmt.Sprintf("01QUEUE%019d", i)
			req := platform.JobRequest{RunID: "R1", Job: "send-reminder", Trigger: "queue", QueueID: &qid, Payload: raw}
			if err := jobs.SendReminder(context.Background(), req); err != nil {
				t.Fatal(err)
			}
		}
		return keys, slices.Clone(sender.sent)
	}
	baseKeys, baseSent := run()
	if len(baseKeys) == 0 || len(baseSent) == 0 {
		t.Fatalf("baseline is empty: keys %v, sent %v", baseKeys, baseSent)
	}
	if baseSent[0].Via != "both" || baseSent[0].Channel != "all" || !slices.Equal(baseSent[0].PersonalDestinationIDs, []int64{501, 502}) {
		t.Fatalf("baseline message = %+v", baseSent[0])
	}

	hn.wantStatus(hn.as(alice, "PUT", kindRoutingPath(kindBirthdayID), ruleBodyJSON("off")), 200, "")
	got := hn.routing(alice)
	if len(got.KindRules) != 1 || got.KindRules[0].Ntfy != "off" {
		t.Fatalf("stored rules = %+v", got)
	}

	// Rerun on the same store from a clean send history.
	hn.store.remSent = nil
	hn.store.jobRuns = map[string]string{}
	sender.sent, sender.calls = nil, nil
	queue.calls, queue.seenKeys = nil, nil
	var logs strings.Builder
	jobs.Logger = slog.New(slog.NewTextHandler(&logs, nil))
	keys, sent := run()
	if !slices.Equal(keys, baseKeys) {
		t.Errorf("queued jobs changed: %v, baseline %v", keys, baseKeys)
	}
	if len(sent) != 0 || len(sender.calls) != 0 {
		t.Errorf("an off rule sent %+v, calls %v", sent, sender.calls)
	}
	var rows []string
	for _, r := range hn.store.remSent {
		rows = append(rows, r.Outcome)
	}
	if !slices.Equal(rows, []string{"skipped"}) || !strings.Contains(logs.String(), "reason=routed_off") {
		t.Errorf("rows = %v, log = %q, want one skipped routed_off", rows, logs.String())
	}
}
