package app

import (
	"context"
	"errors"
	"io/fs"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
	"github.com/gpropersi/apps/apps/trips/migrations"
)

// checkList reads the quoted values of `<constraint> CHECK (<column> IN (...))` from the named migration file.
func checkList(t *testing.T, file, constraint, column string) []string {
	t.Helper()
	sql, err := fs.ReadFile(migrations.FS, file)
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(constraint + ` CHECK \(` + column + ` IN \(([^)]*)\)\)`).FindSubmatch(sql)
	if m == nil {
		t.Fatalf("%s is not in the migration", constraint)
	}
	var got []string
	for _, v := range strings.Split(string(m[1]), ",") {
		got = append(got, strings.Trim(strings.TrimSpace(v), "'"))
	}
	return got
}

func TestTypeIconsMatchTheMigrationCheck(t *testing.T) {
	if got := checkList(t, "00004_items.sql", "custom_types_icon_check", "icon"); !reflect.DeepEqual(got, typeIcons) {
		t.Fatalf("migration CHECK %v != typeIcons %v", got, typeIcons)
	}
}

func TestItemTypesMatchTheMigrationCheck(t *testing.T) {
	if got := checkList(t, "00004_items.sql", "items_type_check", "type"); !reflect.DeepEqual(got, itemTypes) {
		t.Fatalf("migration CHECK %v != itemTypes %v", got, itemTypes)
	}
}

func TestTodoCadencesMatchTheMigrationCheck(t *testing.T) {
	if got := checkList(t, "00007_todos.sql", "todos_cadence_check", "cadence"); !reflect.DeepEqual(got, todoCadences) {
		t.Fatalf("migration CHECK %v != todoCadences %v", got, todoCadences)
	}
}

// mustDate is 2026-03-01 plus day days, at UTC midnight (as pgtype.Date holds it).
func mustDate(day int) time.Time { return time.Date(2026, 3, 1+day, 0, 0, 0, 0, time.UTC) }

func seededTripWithTypeAndItem(st *fakeStore) (tripID, typeID, itemID int64) {
	tripID = st.seedTrip(db.Trip{Name: "T", TimeZone: "UTC", Status: "active", Version: 1})
	typeID = st.seedCustomType(db.CustomType{TripID: tripID, Name: "Spa", Icon: "star", Tint: 1})
	itemID = st.seedItem(db.Item{TripID: tripID, Type: "custom", CustomTypeID: pgtype.Int8{Int64: typeID, Valid: true},
		Title: "Massage", TimeZone: "UTC"})
	return tripID, typeID, itemID
}

func TestFakeRefusesDeletingAReferencedCustomType(t *testing.T) {
	st := newFakeStore()
	tripID, typeID, itemID := seededTripWithTypeAndItem(st)
	_, err := st.DeleteCustomType(context.Background(), db.DeleteCustomTypeParams{ID: typeID, TripID: tripID})
	if !errors.Is(err, errTypeReferenced) {
		t.Fatalf("delete of a used type = %v, want errTypeReferenced", err)
	}
	if len(st.customTypeRows()) != 1 {
		t.Fatal("the used type was removed")
	}
	// Once the item is gone the delete goes through.
	if n, err := st.DeleteItem(context.Background(), db.DeleteItemParams{ID: itemID, TripID: tripID}); n != 1 || err != nil {
		t.Fatalf("delete item = %d, %v", n, err)
	}
	if n, err := st.DeleteCustomType(context.Background(), db.DeleteCustomTypeParams{ID: typeID, TripID: tripID}); n != 1 || err != nil {
		t.Fatalf("delete unused type = %d, %v", n, err)
	}
}

func TestFakeTripDeleteCascadesItemsAndTypesAndRollsBack(t *testing.T) {
	st := newFakeStore()
	tripID, _, _ := seededTripWithTypeAndItem(st)
	other := st.seedTrip(db.Trip{Name: "Other", TimeZone: "UTC", Status: "active", Version: 1})
	st.seedItem(db.Item{TripID: other, Type: "food", Title: "Lunch", TimeZone: "UTC"})
	before := snapshot(st)

	boom := errors.New("rollback")
	err := st.InTx(context.Background(), func(q db.Querier) error {
		if n, err := q.DeleteTrip(context.Background(), tripID); n != 1 || err != nil {
			t.Fatalf("delete trip = %d, %v", n, err)
		}
		return boom
	})
	if !errors.Is(err, boom) {
		t.Fatalf("InTx = %v", err)
	}
	if snapshot(st) != before {
		t.Fatal("a rolled-back trip delete did not restore the trip's items and types")
	}

	if n, err := st.DeleteTrip(context.Background(), tripID); n != 1 || err != nil {
		t.Fatalf("delete trip = %d, %v", n, err)
	}
	for _, it := range st.itemRows() {
		if it.TripID == tripID {
			t.Fatal("the deleted trip's item remains")
		}
	}
	if len(st.itemRows()) != 1 {
		t.Fatal("another trip's item was removed")
	}
	if len(st.customTypeRows()) != 0 {
		t.Fatal("the deleted trip's custom type remains")
	}
}

func TestFakeItemQueriesAreScopedByTripAndOrdered(t *testing.T) {
	st := newFakeStore()
	a := st.seedTrip(db.Trip{Name: "A", TimeZone: "UTC", Status: "active", Version: 1})
	b := st.seedTrip(db.Trip{Name: "B", TimeZone: "UTC", Status: "active", Version: 1})
	d := func(day int) pgtype.Date { return pgtype.Date{Time: mustDate(day), Valid: true} }
	tm := func(us int64) pgtype.Time { return pgtype.Time{Microseconds: us, Valid: true} }
	id3 := st.seedItem(db.Item{TripID: a, Type: "food", Title: "no time", StartDate: d(1), TimeZone: "UTC"})
	id2 := st.seedItem(db.Item{TripID: a, Type: "food", Title: "late", StartDate: d(1), StartTime: tm(5e6), TimeZone: "UTC"})
	id1 := st.seedItem(db.Item{TripID: a, Type: "food", Title: "early", StartDate: d(1), StartTime: tm(1e6), TimeZone: "UTC"})
	id0 := st.seedItem(db.Item{TripID: a, Type: "food", Title: "day before", StartDate: d(0), TimeZone: "UTC"})
	st.seedItem(db.Item{TripID: b, Type: "food", Title: "other trip", StartDate: d(0), TimeZone: "UTC"})
	got, err := st.ListItems(context.Background(), a)
	if err != nil {
		t.Fatal(err)
	}
	var ids []int64
	for _, it := range got {
		ids = append(ids, it.ID)
	}
	if want := []int64{id0, id1, id2, id3}; !reflect.DeepEqual(ids, want) {
		t.Fatalf("order = %v, want %v", ids, want)
	}
	if _, err := st.GetItem(context.Background(), db.GetItemParams{TripID: b, ID: id1}); err == nil {
		t.Fatal("GetItem crossed trips")
	}
}
