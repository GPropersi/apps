package app

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

const (
	pOwner    = "owner@x.y"
	pEditor   = "editor@x.y"
	pViewer   = "viewer@x.y"
	pStranger = "stranger@x.y"
	pOdd      = "odd@x.y"
)

func d(s string) pgtype.Date {
	t, err := time.Parse(dateLayout, s)
	if err != nil {
		panic(err)
	}
	return pgtype.Date{Time: t, Valid: true}
}

func raw(s string) json.RawMessage { return json.RawMessage(s) }

func goodReq() tripRequest {
	return tripRequest{Name: raw(`"Lisbon"`), StartDate: raw(`"2027-05-01"`), EndDate: raw(`"2027-05-05"`),
		TimeZone: raw(`"Europe/Lisbon"`), Version: raw(`1`)}
}

// seedFull seeds an active trip at version 1 with all five personas.
func seedFull(st *fakeStore, status string, version int64) int64 {
	id := st.seedTrip(db.Trip{Name: "Old", StartDate: d("2027-01-01"), EndDate: d("2027-01-03"), TimeZone: "UTC",
		Status: status, Version: version})
	st.seedTripMember(id, pOwner, "owner")
	st.seedTripMember(id, pEditor, "editor")
	st.seedTripMember(id, pViewer, "viewer")
	st.seedTripMember(id, pOdd, "admin")
	return id
}

func svc(t *testing.T) (*tripService, *fakeStore) {
	h := newHarness(t)
	return h.srv.Trips, h.store
}

func validationCode(t *testing.T, err error) string {
	t.Helper()
	var ve *validationError
	if !errors.As(err, &ve) {
		t.Fatalf("err = %v, want *validationError", err)
	}
	return ve.code
}

func TestRoleAllowsTable(t *testing.T) {
	acts := []tripAction{actRead, actEdit, actDelete}
	want := map[role][3]bool{
		roleOwner:  {true, true, true},
		roleEditor: {true, true, false},
		roleViewer: {true, false, false},
	}
	for r, w := range want {
		for i, a := range acts {
			if r.allows(a) != w[i] {
				t.Errorf("%s.allows(%d) = %v, want %v", r, a, r.allows(a), w[i])
			}
		}
	}
	for _, r := range []role{"", "admin", "OWNER", "owner "} {
		for _, a := range append(acts, 0, 99) {
			if r.allows(a) {
				t.Errorf("role %q allows action %d", r, a)
			}
		}
	}
	if roleOwner.allows(0) || roleOwner.allows(99) {
		t.Error("owner allows an unknown action")
	}
}

func TestUnknownRoleDenied(t *testing.T) {
	s, st := svc(t)
	id := seedFull(st, "active", 1)
	ctx := context.Background()
	if _, err := s.Get(ctx, pOdd, id); !errors.Is(err, errRoleDenied) {
		t.Errorf("Get odd = %v", err)
	}
	if _, err := s.Update(ctx, pOdd, id, goodReq()); !errors.Is(err, errRoleDenied) {
		t.Errorf("Update odd = %v", err)
	}
	if err := s.Delete(ctx, pOdd, id, goodReq()); !errors.Is(err, errRoleDenied) {
		t.Errorf("Delete odd = %v", err)
	}
}

func TestStrangerAndMissingTripNotFound(t *testing.T) {
	s, st := svc(t)
	id := seedFull(st, "active", 1)
	ctx := context.Background()
	for _, tc := range []struct {
		actor string
		id    int64
	}{{pStranger, id}, {pOwner, id + 100}} {
		if _, err := s.Get(ctx, tc.actor, tc.id); !errors.Is(err, errTripNotFound) {
			t.Errorf("Get %v = %v", tc, err)
		}
		if _, err := s.Update(ctx, tc.actor, tc.id, goodReq()); !errors.Is(err, errTripNotFound) {
			t.Errorf("Update %v = %v", tc, err)
		}
		if err := s.Delete(ctx, tc.actor, tc.id, goodReq()); !errors.Is(err, errTripNotFound) {
			t.Errorf("Delete %v = %v", tc, err)
		}
	}
	if got, err := s.List(ctx, pStranger); err != nil || len(got) != 0 {
		t.Errorf("List stranger = %v, %v", got, err)
	}
	if n := len(st.tripRows()); n != 1 {
		t.Errorf("trips = %d, want 1", n)
	}
}

func TestDraftVisibility(t *testing.T) {
	s, st := svc(t)
	id := seedFull(st, "draft", 1)
	ctx := context.Background()
	if v, err := s.Get(ctx, pOwner, id); err != nil || v.Role != roleOwner {
		t.Errorf("Get owner draft = %v, %v", v, err)
	}
	for _, a := range []string{pEditor, pViewer, pOdd} {
		if _, err := s.Get(ctx, a, id); !errors.Is(err, errTripNotFound) {
			t.Errorf("Get draft as %s = %v", a, err)
		}
		if _, err := s.Update(ctx, a, id, goodReq()); !errors.Is(err, errTripNotFound) {
			t.Errorf("Update draft as %s = %v", a, err)
		}
		if err := s.Delete(ctx, a, id, goodReq()); !errors.Is(err, errTripNotFound) {
			t.Errorf("Delete draft as %s = %v", a, err)
		}
	}
	for _, a := range []string{pOwner, pEditor, pViewer, pOdd, pStranger} {
		if got, _ := s.List(ctx, a); len(got) != 0 {
			t.Errorf("List %s shows a draft", a)
		}
	}
}

func TestUnknownStatusOwnerNotFound(t *testing.T) {
	s, st := svc(t)
	id := seedFull(st, "archived", 1)
	ctx := context.Background()
	if _, err := s.Get(ctx, pOwner, id); !errors.Is(err, errTripNotFound) {
		t.Errorf("Get = %v", err)
	}
	if _, err := s.Update(ctx, pOwner, id, goodReq()); !errors.Is(err, errTripNotFound) {
		t.Errorf("Update = %v", err)
	}
	if err := s.Delete(ctx, pOwner, id, goodReq()); !errors.Is(err, errTripNotFound) {
		t.Errorf("Delete = %v", err)
	}
}

func TestCreate(t *testing.T) {
	s, st := svc(t)
	ctx := context.Background()
	req := goodReq()
	req.Version = nil
	v, err := s.Create(ctx, pOwner, req)
	if err != nil {
		t.Fatal(err)
	}
	if v.Trip.Status != "active" || v.Trip.Version != 1 || v.Role != roleOwner {
		t.Errorf("view = %+v", v)
	}
	rows := st.tripMemberRows()
	if len(rows) != 1 || rows[0].Email != pOwner || rows[0].Role != "owner" || rows[0].TripID != v.Trip.ID {
		t.Errorf("members = %+v", rows)
	}
}

func TestCreateRollsBackWhenOwnerInsertFails(t *testing.T) {
	s, st := svc(t)
	st.mu.Lock()
	st.failInsertTripMember = errors.New("boom")
	st.mu.Unlock()
	if _, err := s.Create(context.Background(), pOwner, goodReq()); err == nil || err.Error() != "boom" {
		t.Fatalf("err = %v, want boom", err)
	}
	if len(st.tripRows()) != 0 || len(st.tripMemberRows()) != 0 {
		t.Errorf("rows left: %v %v", st.tripRows(), st.tripMemberRows())
	}
}

func TestCreateCap(t *testing.T) {
	h := newHarnessLogged(t, nil)
	s, st := h.srv.Trips, h.store
	for i := 0; i < maxOwnedTrips; i++ {
		id := st.seedTrip(db.Trip{Name: "t", StartDate: d("2027-01-01"), EndDate: d("2027-01-02"), TimeZone: "UTC", Status: "active", Version: 1})
		st.seedTripMember(id, pOwner, "owner")
	}
	if _, err := s.Create(context.Background(), pOwner, goodReq()); !errors.Is(err, errTooManyTrips) {
		t.Fatalf("err = %v", err)
	}
	if len(st.tripRows()) != maxOwnedTrips || len(st.tripMemberRows()) != maxOwnedTrips {
		t.Error("cap refusal wrote rows")
	}
	logs := h.logs.String()
	if !strings.Contains(logs, "trip cap reached") || !strings.Contains(logs, "count=200") ||
		strings.Contains(logs, pOwner) || strings.Contains(logs, "Lisbon") {
		t.Errorf("logs = %q", logs)
	}
	if _, err := s.Create(context.Background(), pEditor, goodReq()); err != nil {
		t.Errorf("another person: %v", err)
	}
}

func TestValidationAfterAuthorisationBeforeVersion(t *testing.T) {
	s, st := svc(t)
	id := seedFull(st, "active", 5)
	ctx := context.Background()
	bad := goodReq()
	bad.Name = raw(`"   "`)
	bad.Version = raw(`1`) // stale too
	if _, err := s.Update(ctx, pStranger, id, bad); !errors.Is(err, errTripNotFound) {
		t.Errorf("stranger = %v", err)
	}
	if _, err := s.Update(ctx, pViewer, id, bad); !errors.Is(err, errRoleDenied) {
		t.Errorf("viewer = %v", err)
	}
	if err := s.Delete(ctx, pEditor, id, bad); !errors.Is(err, errRoleDenied) {
		t.Errorf("editor delete = %v", err)
	}
	_, err := s.Update(ctx, pEditor, id, bad)
	if code := validationCode(t, err); code != "invalid_name" {
		t.Errorf("code = %s", code)
	}
}

func TestValidationCodesAndPrecedence(t *testing.T) {
	cases := []struct {
		name string
		mut  func(*tripRequest)
		want string
	}{
		{"name wrong type", func(r *tripRequest) { r.Name = raw(`5`) }, "invalid_body"},
		{"name null", func(r *tripRequest) { r.Name = raw(`null`) }, "invalid_body"},
		{"zone absent", func(r *tripRequest) { r.TimeZone = nil }, "invalid_body"},
		{"status null", func(r *tripRequest) { r.Status = raw(`null`) }, "status_not_allowed"},
		{"status string", func(r *tripRequest) { r.Status = raw(`"draft"`) }, "status_not_allowed"},
		{"status and bad name", func(r *tripRequest) { r.Status = raw(`"draft"`); r.Name = raw(`""`) }, "status_not_allowed"},
		{"wrong type beats status", func(r *tripRequest) { r.Status = raw(`"x"`); r.Name = raw(`1`) }, "invalid_body"},
		{"empty name", func(r *tripRequest) { r.Name = raw(`" "`) }, "invalid_name"},
		{"101 runes", func(r *tripRequest) {
			s := make([]rune, 101)
			for i := range s {
				s[i] = 'é'
			}
			b, _ := json.Marshal(string(s))
			r.Name = b
		}, "invalid_name"},
		{"NUL", func(r *tripRequest) { r.Name = raw(`"a\u0000b"`) }, "invalid_name"},
		{"bad format", func(r *tripRequest) { r.StartDate = raw(`"2027-5-1"`) }, "invalid_date"},
		{"year range", func(r *tripRequest) { r.StartDate = raw(`"1899-12-31"`); r.EndDate = raw(`"1900-01-02"`) }, "invalid_date"},
		{"end before start", func(r *tripRequest) { r.EndDate = raw(`"2027-04-30"`) }, "invalid_dates"},
		{"too long", func(r *tripRequest) { r.StartDate = raw(`"2027-01-01"`); r.EndDate = raw(`"2028-01-02"`) }, "invalid_dates"},
		{"bad zone", func(r *tripRequest) { r.TimeZone = raw(`"Mars/Base"`) }, "invalid_zone"},
		{"Local zone", func(r *tripRequest) { r.TimeZone = raw(`"Local"`) }, "invalid_zone"},
		{"name and zone", func(r *tripRequest) { r.Name = raw(`""`); r.TimeZone = raw(`"Mars/Base"`) }, "invalid_name"},
		{"version missing", func(r *tripRequest) { r.Version = nil }, "invalid_version"},
		{"version null", func(r *tripRequest) { r.Version = raw(`null`) }, "invalid_version"},
		{"version float", func(r *tripRequest) { r.Version = raw(`1.0`) }, "invalid_version"},
		{"version string", func(r *tripRequest) { r.Version = raw(`"1"`) }, "invalid_version"},
		{"version zero", func(r *tripRequest) { r.Version = raw(`0`) }, "invalid_version"},
		{"version negative", func(r *tripRequest) { r.Version = raw(`-1`) }, "invalid_version"},
		{"version huge", func(r *tripRequest) { r.Version = raw(`99999999999999999999`) }, "invalid_version"},
		{"version bool", func(r *tripRequest) { r.Version = raw(`true`) }, "invalid_version"},
		{"zone beats version", func(r *tripRequest) { r.TimeZone = raw(`"Mars/Base"`); r.Version = nil }, "invalid_zone"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := goodReq()
			tc.mut(&req)
			_, _, err := parse(req, true)
			if code := validationCode(t, err); code != tc.want {
				t.Errorf("code = %s, want %s", code, tc.want)
			}
		})
	}
	var decoded tripRequest
	if err := json.Unmarshal([]byte(`{"status":null,"version":null}`), &decoded); err != nil ||
		string(decoded.Status) != "null" || string(decoded.Version) != "null" {
		t.Errorf("null keys decode to %q %q (%v)", decoded.Status, decoded.Version, err)
	}
	edge := goodReq()
	edge.StartDate, edge.EndDate = raw(`"2027-01-01"`), raw(`"2028-01-01"`) // exactly 365 days
	if _, _, err := parse(edge, true); err != nil {
		t.Errorf("365 days refused: %v", err)
	}
	in, v, err := parse(goodReq(), true)
	if err != nil || v != 1 || in.Name != "Lisbon" {
		t.Errorf("good parse = %+v %d %v", in, v, err)
	}
	req := goodReq()
	req.Name, req.TimeZone, req.Version = raw(`"  Trim  "`), raw(`" UTC "`), nil
	in, _, err = parse(req, false)
	if err != nil || in.Name != "Trim" || in.TimeZone != "UTC" {
		t.Errorf("trim parse = %+v %v", in, err)
	}
}

func TestUpdate(t *testing.T) {
	s, st := svc(t)
	id := seedFull(st, "active", 3)
	ctx := context.Background()
	req := goodReq()
	req.Version = raw(`3`)
	v, err := s.Update(ctx, pEditor, id, req)
	if err != nil || v.Trip.Version != 4 || v.Trip.Name != "Lisbon" || v.Trip.Status != "active" || v.Role != roleEditor {
		t.Fatalf("update = %+v %v", v, err)
	}
	// viewer is denied even with a stale version
	req.Version = raw(`1`)
	if _, err := s.Update(ctx, pViewer, id, req); !errors.Is(err, errRoleDenied) {
		t.Errorf("viewer = %v", err)
	}
	// stale version
	req.Name = raw(`"Other"`)
	_, err = s.Update(ctx, pOwner, id, req)
	var vc *versionConflictError
	if !errors.As(err, &vc) || vc.current.Trip.Name != "Lisbon" || vc.current.Trip.Version != 4 || vc.expected != 1 {
		t.Fatalf("conflict = %v", err)
	}
	if rows := st.tripRows(); rows[0].Name != "Lisbon" || rows[0].Version != 4 || rows[0].Status != "active" {
		t.Errorf("stored = %+v", rows[0])
	}
}

func TestUpdateRace(t *testing.T) {
	s, st := svc(t)
	ctx := context.Background()
	for i := 0; i < 50; i++ {
		id := seedFull(st, "active", 7)
		start := make(chan struct{})
		var wg sync.WaitGroup
		errs := make([]error, 2)
		for j, who := range []string{pOwner, pEditor} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				req := goodReq()
				req.Version = raw(`7`)
				<-start
				_, errs[j] = s.Update(ctx, who, id, req)
			}()
		}
		close(start)
		wg.Wait()
		ok, conflicts := 0, 0
		var stored db.Trip
		for _, r := range st.tripRows() {
			if r.ID == id {
				stored = r
			}
		}
		for _, err := range errs {
			var vc *versionConflictError
			switch {
			case err == nil:
				ok++
			case errors.As(err, &vc):
				conflicts++
				if vc.current.Trip.Version != stored.Version {
					t.Fatalf("iter %d: conflict current %d, stored %d", i, vc.current.Trip.Version, stored.Version)
				}
			default:
				t.Fatalf("iter %d: %v", i, err)
			}
		}
		if ok != 1 || conflicts != 1 || stored.Version != 8 {
			t.Fatalf("iter %d: ok=%d conflicts=%d version=%d", i, ok, conflicts, stored.Version)
		}
	}
}

func TestDelete(t *testing.T) {
	s, st := svc(t)
	id := seedFull(st, "active", 2)
	ctx := context.Background()
	stale := tripRequest{Version: raw(`1`)}
	cur := tripRequest{Version: raw(`2`)}
	if err := s.Delete(ctx, pEditor, id, cur); !errors.Is(err, errRoleDenied) {
		t.Errorf("editor = %v", err)
	}
	err := s.Delete(ctx, pOwner, id, stale)
	var vc *versionConflictError
	if !errors.As(err, &vc) || vc.expected != 1 || vc.current.Trip.Version != 2 {
		t.Fatalf("stale = %v", err)
	}
	if len(st.tripRows()) != 1 {
		t.Fatal("stale delete removed the trip")
	}
	if err := s.Delete(ctx, pOwner, id, tripRequest{}); validationCode(t, err) != "invalid_version" {
		t.Errorf("missing version = %v", err)
	}
	if err := s.Delete(ctx, pOwner, id, cur); err != nil {
		t.Fatal(err)
	}
	if len(st.tripRows()) != 0 || len(st.tripMemberRows()) != 0 {
		t.Errorf("left: %v %v", st.tripRows(), st.tripMemberRows())
	}
}

func TestList(t *testing.T) {
	s, st := svc(t)
	ctx := context.Background()
	mk := func(start string, status string, members map[string]string) int64 {
		id := st.seedTrip(db.Trip{Name: start, StartDate: d(start), EndDate: d(start), TimeZone: "UTC", Status: status, Version: 1})
		for e, r := range members {
			st.seedTripMember(id, e, r)
		}
		return id
	}
	b := mk("2027-03-01", "active", map[string]string{pOwner: "owner", pViewer: "viewer", pOdd: "admin"})
	a := mk("2027-02-01", "active", map[string]string{pOwner: "owner"})
	c := mk("2027-03-01", "active", map[string]string{pOwner: "viewer"})
	mk("2027-01-01", "draft", map[string]string{pOwner: "owner"})
	mk("2027-01-01", "active", map[string]string{pStranger: "owner"})
	got, err := s.List(ctx, pOwner)
	if err != nil || len(got) != 3 || got[0].Trip.ID != a || got[1].Trip.ID != b || got[2].Trip.ID != c || got[2].Role != roleViewer {
		t.Fatalf("owner list = %+v %v", got, err)
	}
	if got, _ := s.List(ctx, pOdd); len(got) != 0 {
		t.Errorf("odd sees %d trips", len(got))
	}
	if got, _ := s.List(ctx, pViewer); len(got) != 1 || got[0].Trip.ID != b {
		t.Errorf("viewer list = %+v", got)
	}
	if got, err := s.List(ctx, "nobody@x.y"); err != nil || got == nil || len(got) != 0 {
		t.Errorf("empty list = %#v %v", got, err)
	}
}

func TestStoreErrorsReturnedUnchanged(t *testing.T) {
	s, st := svc(t)
	id := seedFull(st, "active", 1)
	boom := errors.New("boom")
	st.mu.Lock()
	st.failTripStore = boom
	st.mu.Unlock()
	if _, err := s.Get(context.Background(), pOwner, id); !errors.Is(err, boom) || errors.Is(err, errTripNotFound) {
		t.Errorf("Get = %v", err)
	}
}

func TestTripJSON(t *testing.T) {
	v := tripView{Role: roleEditor, Trip: db.Trip{ID: 3, Name: "n", StartDate: d("2027-05-01"), EndDate: d("2027-05-02"),
		TimeZone: "UTC", Status: "active", Version: 2, UpdatedAt: pgtype.Timestamptz{Time: time.Date(2027, 1, 2, 3, 4, 5, 0, time.UTC), Valid: true}}}
	b, _ := json.Marshal(tripJSON(v))
	want := `{"id":3,"name":"n","start_date":"2027-05-01","end_date":"2027-05-02","time_zone":"UTC","status":"active","version":2,"role":"editor","updated_at":"2027-01-02T03:04:05Z"}`
	if string(b) != want {
		t.Errorf("json = %s", b)
	}
}
