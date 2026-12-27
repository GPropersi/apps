package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// strandReq is a trip PUT body for the seedLong trip (2027-03-01..2027-03-10, Europe/Lisbon).
func strandReq(name, start, end, zone, version string) tripRequest {
	return tripRequest{Name: rawJSON(`"` + name + `"`), StartDate: rawJSON(`"` + start + `"`), EndDate: rawJSON(`"` + end + `"`),
		TimeZone: rawJSON(`"` + zone + `"`), Version: rawJSON(version)}
}

func strandRefs(t *testing.T, err error) (string, []itemRef) {
	t.Helper()
	var ru *recordsInUseError
	if !errors.As(err, &ru) {
		t.Fatalf("err = %v, want *recordsInUseError", err)
	}
	return ru.code, ru.items
}

func seedStrandItems(st *fakeStore, id int64) (early, late, stay int64) {
	early = seedFood(st, id, "Early", "2027-03-02", 1)
	late = seedFood(st, id, "Late", "2027-03-09", 1)
	stay = st.seedItem(db.Item{TripID: id, Type: "stay", Title: "Hotel", StartDate: dateOf("2027-03-04"), EndDate: dateOf("2027-03-08"),
		TimeZone: "UTC", Version: 1})
	return
}

func TestTripUpdateRefusesStrandingDates(t *testing.T) {
	s, st := newSvc(t)
	id := seedLong(st)
	early, late, stay := seedStrandItems(st, id)
	tripsBefore, itemsBefore := st.tripRows(), st.itemRows()
	ctx := context.Background()

	// both ends narrowed: Early and Late named in contract order
	code, refs := strandRefs(t, errOf(s.Update(ctx, pOwner, id, strandReq("Long", "2027-03-03", "2027-03-07", "Europe/Lisbon", "1"))))
	if code != "dates_strand_items" || len(refs) != 3 || refs[0].ID != early || refs[1].ID != stay || refs[2].ID != late {
		t.Fatalf("refs = %v %+v", code, refs)
	}
	// only the stay's check-out falls after the new end
	_, refs = strandRefs(t, errOf(s.Update(ctx, pOwner, id, strandReq("Long", "2027-03-01", "2027-03-07", "Europe/Lisbon", "1"))))
	if len(refs) != 2 || refs[0].ID != stay || refs[1].ID != late {
		t.Fatalf("stay refs = %+v", refs)
	}
	if !reflect.DeepEqual(st.tripRows(), tripsBefore) || !reflect.DeepEqual(st.itemRows(), itemsBefore) {
		t.Fatal("a refused change altered stored rows")
	}
}

func TestTripUpdateAllowsHarmlessChanges(t *testing.T) {
	s, st := newSvc(t)
	id := seedLong(st)
	seedStrandItems(st, id)
	itemsBefore := st.itemRows()
	ctx := context.Background()
	for i, r := range []tripRequest{
		strandReq("Long", "2027-02-20", "2027-03-20", "Europe/Lisbon", "1"),    // widening
		strandReq("Renamed", "2027-02-20", "2027-03-20", "Europe/Lisbon", "2"), // same-date rename
		strandReq("Renamed", "2027-02-20", "2027-03-20", "Asia/Tokyo", "3"),    // same-date zone change
		strandReq("Renamed", "2027-03-02", "2027-03-09", "Asia/Tokyo", "4"),    // narrowing to exactly the items
	} {
		if _, err := s.Update(ctx, pOwner, id, r); err != nil {
			t.Fatalf("change %d: %v", i, err)
		}
	}
	if !reflect.DeepEqual(st.itemRows(), itemsBefore) {
		t.Fatal("a trip change altered items")
	}
}

func TestTripUpdateCheckOrder(t *testing.T) {
	s, st := newSvc(t)
	id := seedLong(st)
	seedStrandItems(st, id)
	ctx := context.Background()

	// stale + stranding: version_conflict
	_, err := s.Update(ctx, pOwner, id, strandReq("Long", "2027-03-03", "2027-03-08", "Europe/Lisbon", "9"))
	var vc *versionConflictError
	if !errors.As(err, &vc) {
		t.Fatalf("stale+strand = %v, want version conflict", err)
	}
	// invalid body + stranding, and invalid body + stale + stranding: the 400
	bad := strandReq("", "2027-03-03", "2027-03-08", "Europe/Lisbon", "1")
	if code := validationCode(t, errOf(s.Update(ctx, pOwner, id, bad))); code != "invalid_name" {
		t.Errorf("invalid+strand = %s", code)
	}
	bad.Version = rawJSON(`9`)
	if code := validationCode(t, errOf(s.Update(ctx, pOwner, id, bad))); code != "invalid_name" {
		t.Errorf("invalid+stale+strand = %s", code)
	}
}

func TestTripPutStrandHandler(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	id := seedLong(hn.store)
	early, late, stay := seedStrandItems(hn.store, id)
	tripsBefore, itemsBefore := hn.store.tripRows(), hn.store.itemRows()
	put := func(start, end, name, version string) *httptest.ResponseRecorder {
		b := `{"name":"` + name + `","start_date":"` + start + `","end_date":"` + end + `","time_zone":"Europe/Lisbon","version":` + version + `}`
		return hn.as(pOwner, req{method: "PUT", path: tripURL(id), body: b})
	}
	rec := put("2027-03-03", "2027-03-07", "Long", "1")
	var got struct {
		Error string `json:"error"`
		Items []struct {
			ID int64 `json:"id"`
		} `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || rec.Code != http.StatusConflict || got.Error != "dates_strand_items" ||
		len(got.Items) != 3 || got.Items[0].ID != early || got.Items[1].ID != stay || got.Items[2].ID != late ||
		!strings.Contains(rec.Body.String(), `"start_date":"2027-03-02"`) {
		t.Fatalf("PUT = %d %s", rec.Code, rec.Body.String())
	}
	if logs := hn.logs.String(); !strings.Contains(logs, "trip dates strand items") || !strings.Contains(logs, "count=3") {
		t.Errorf("strand not logged with its count: %q", logs)
	}
	wantCode(t, "stale+strand", put("2027-03-03", "2027-03-07", "Long", "9"), 409, "version_conflict")
	wantCode(t, "invalid+strand", put("2027-03-03", "2027-03-07", "", "1"), 400, "invalid_name")
	wantCode(t, "invalid+stale+strand", put("2027-03-03", "2027-03-07", "", "9"), 400, "invalid_name")
	if !reflect.DeepEqual(hn.store.tripRows(), tripsBefore) || !reflect.DeepEqual(hn.store.itemRows(), itemsBefore) {
		t.Fatal("a refused PUT altered stored rows")
	}
	if rec := put("2027-02-01", "2027-03-31", "Renamed", "1"); rec.Code != http.StatusOK {
		t.Fatalf("widening PUT = %d %s", rec.Code, rec.Body.String())
	}
	if rows := hn.store.tripRows(); rows[0].Name != "Renamed" || rows[0].Version != 2 {
		t.Fatalf("stored = %+v", rows[0])
	}
}

func TestTripDeleteCascadesToTypesAndItems(t *testing.T) {
	hn := newHarness(t)
	id := seedLong(hn.store)
	typeID := seedType(hn.store, id, "Spa", 1)
	seedTypeItem(hn.store, id, typeID, "Massage", "2027-03-02", nil, 1)
	rec := hn.as(pOwner, req{method: "DELETE", path: tripURL(id), body: `{"version":1}`})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("delete = %d %q", rec.Code, rec.Body.String())
	}
	if n := len(hn.store.itemRows()); n != 0 {
		t.Errorf("%d item rows remain after the trip delete", n)
	}
	if n := len(hn.store.customTypeRows()); n != 0 {
		t.Errorf("%d custom type rows remain after the trip delete", n)
	}
}

// TestItemCreateRacingNarrowingDates: the trip-row lock serialises the two, so exactly one is refused and the stored
// state never holds an item outside the stored dates.
func TestItemCreateRacingNarrowingDates(t *testing.T) {
	hn := newHarness(t)
	ctx := context.Background()
	for i := 0; i < 50; i++ {
		id := seedLong(hn.store)
		start := make(chan struct{})
		var wg sync.WaitGroup
		var itemErr, tripErr error
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			_, itemErr = hn.srv.Items.CreateItem(ctx, pOwner, id, itemReq(body(food(), "start_date", "2027-03-08")))
		}()
		go func() {
			defer wg.Done()
			<-start
			_, tripErr = hn.srv.Trips.Update(ctx, pOwner, id, strandReq("Long", "2027-03-01", "2027-03-05", "Europe/Lisbon", "1"))
		}()
		close(start)
		wg.Wait()
		itemRefused := itemErr != nil
		if itemRefused {
			if code := validationCode(t, itemErr); code != "outside_trip_dates" {
				t.Fatalf("iter %d: item err %s", i, code)
			}
		}
		tripRefused := tripErr != nil
		if tripRefused {
			if code, _ := strandRefs(t, tripErr); code != "dates_strand_items" {
				t.Fatalf("iter %d: trip err %s", i, code)
			}
		}
		if itemRefused == tripRefused {
			t.Fatalf("iter %d: item refused=%v trip refused=%v, want exactly one", i, itemRefused, tripRefused)
		}
		var trip db.Trip
		for _, r := range hn.store.tripRows() {
			if r.ID == id {
				trip = r
			}
		}
		items := 0
		for _, it := range hn.store.itemRows() {
			if it.TripID != id {
				continue
			}
			items++
			last := it.StartDate
			if it.EndDate.Valid {
				last = it.EndDate
			}
			if it.StartDate.Time.Before(trip.StartDate.Time) || last.Time.After(trip.EndDate.Time) {
				t.Fatalf("iter %d: item %d outside stored dates", i, it.ID)
			}
		}
		if wantItems := map[bool]int{true: 0, false: 1}[itemRefused]; items != wantItems ||
			(itemRefused && trip.Version != 2) || (tripRefused && trip.Version != 1) {
			t.Fatalf("iter %d: items=%d trip version=%d (item refused=%v)", i, items, trip.Version, itemRefused)
		}
	}
}

func errOf[T any](_ T, err error) error { return err }
