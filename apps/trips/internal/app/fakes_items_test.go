package app

import (
	"context"
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// ---- custom types and items on the live store (each call takes mu for itself) -------------------------------------------
// Table constraints (CHECKs, the unique name index, the composite FK to the trip's own types) are NOT mirrored here:
// test_image.sh proves them against real Postgres, so handler tests must validate in Go. The one exception is deleting a
// type an item still references, which the fake refuses so a service that skips its in-use check fails a test (the real
// FK is deferred, so it fails at COMMIT instead; the fake fails at the statement, which is stricter). Every query is
// scoped by trip id, as in SQL. failCustomTypeStore and failItemStore fail every query of their table. A delete's undo
// appends, so readers must sort (all do).

var errTypeReferenced = errors.New("fake: custom type is still referenced by an item")

// errTypeNameViolation is what the real unique index on (trip_id, lower(name)) returns when a concurrent write took the
// name between the service's check and its write. The fake returns it from InsertCustomType and UpdateCustomTypeVersioned
// while typeNameViolation is set, so the service's race mapping is exercised.
var errTypeNameViolation = &pgconn.PgError{Code: "23505", ConstraintName: "custom_types_trip_name_idx"}

func now() pgtype.Timestamptz { return pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true} }

// ---- custom types ----

func (s *fakeStore) ListCustomTypes(_ context.Context, tripID int64) ([]db.CustomType, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failCustomTypeStore != nil {
		return nil, s.failCustomTypeStore
	}
	out := []db.CustomType{}
	for _, t := range s.customTypes {
		if t.TripID == tripID {
			out = append(out, t)
		}
	}
	// lower(name) COLLATE "C", id: bytewise on the lowercased name.
	sort.Slice(out, func(i, j int) bool {
		a, b := strings.ToLower(out[i].Name), strings.ToLower(out[j].Name)
		if a != b {
			return a < b
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func (s *fakeStore) GetCustomType(_ context.Context, arg db.GetCustomTypeParams) (db.CustomType, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failCustomTypeStore != nil {
		return db.CustomType{}, s.failCustomTypeStore
	}
	for _, t := range s.customTypes {
		if t.TripID == arg.TripID && t.ID == arg.ID {
			return t, nil
		}
	}
	return db.CustomType{}, pgx.ErrNoRows
}

func (s *fakeStore) InsertCustomType(_ context.Context, arg db.InsertCustomTypeParams) (db.CustomType, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, _, err := s.insertCustomTypeLocked(arg)
	return row, err
}

func (s *fakeStore) insertCustomTypeLocked(arg db.InsertCustomTypeParams) (db.CustomType, undo, error) {
	if s.failCustomTypeStore != nil {
		return db.CustomType{}, nil, s.failCustomTypeStore
	}
	if s.typeNameViolation {
		return db.CustomType{}, nil, errTypeNameViolation
	}
	s.nextTypeID++
	t := db.CustomType{ID: s.nextTypeID, TripID: arg.TripID, Name: arg.Name, Icon: arg.Icon, Tint: arg.Tint, Version: 1,
		CreatedAt: now(), UpdatedAt: now()}
	s.customTypes = append(s.customTypes, t)
	return t, func() { s.removeCustomTypeLocked(t.ID) }, nil
}

func (s *fakeStore) removeCustomTypeLocked(id int64) {
	for i, t := range s.customTypes {
		if t.ID == id {
			s.customTypes = append(s.customTypes[:i], s.customTypes[i+1:]...)
			return
		}
	}
}

func (s *fakeStore) UpdateCustomTypeVersioned(_ context.Context, arg db.UpdateCustomTypeVersionedParams) (db.CustomType, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, _, err := s.updateCustomTypeLocked(arg)
	return row, err
}

// updateCustomTypeLocked is the version-matched UPDATE: no row at the expected version in this trip is pgx.ErrNoRows.
func (s *fakeStore) updateCustomTypeLocked(arg db.UpdateCustomTypeVersionedParams) (db.CustomType, undo, error) {
	if s.failCustomTypeStore != nil {
		return db.CustomType{}, nil, s.failCustomTypeStore
	}
	if s.typeNameViolation {
		return db.CustomType{}, nil, errTypeNameViolation
	}
	for i, t := range s.customTypes {
		if t.ID != arg.ID || t.TripID != arg.TripID || t.Version != arg.ExpectedVersion {
			continue
		}
		prev := t
		t.Name, t.Icon, t.Tint = arg.Name, arg.Icon, arg.Tint
		t.Version++
		t.UpdatedAt = now()
		s.customTypes[i] = t
		return t, func() {
			for j := range s.customTypes {
				if s.customTypes[j].ID == prev.ID {
					s.customTypes[j] = prev
				}
			}
		}, nil
	}
	return db.CustomType{}, nil, pgx.ErrNoRows
}

func (s *fakeStore) DeleteCustomType(_ context.Context, arg db.DeleteCustomTypeParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteCustomTypeLocked(arg)
	return n, err
}

// deleteCustomTypeLocked refuses while an item references the type (the composite FK's effect).
func (s *fakeStore) deleteCustomTypeLocked(arg db.DeleteCustomTypeParams) (int64, undo, error) {
	if s.failCustomTypeStore != nil {
		return 0, nil, s.failCustomTypeStore
	}
	for _, t := range s.customTypes {
		if t.ID != arg.ID || t.TripID != arg.TripID {
			continue
		}
		for _, it := range s.items {
			if it.CustomTypeID.Valid && it.CustomTypeID.Int64 == t.ID && it.TripID == t.TripID {
				return 0, nil, errTypeReferenced
			}
		}
		for _, i := range s.ideas {
			if i.CustomTypeID.Valid && i.CustomTypeID.Int64 == t.ID && i.TripID == t.TripID {
				return 0, nil, errTypeReferenced
			}
		}
		s.removeCustomTypeLocked(t.ID)
		return 1, func() { s.customTypes = append(s.customTypes, t) }, nil
	}
	return 0, nil, nil
}

// ---- items ----

func itemRefRow(i db.Item) db.ListItemsUsingTypeRow {
	return db.ListItemsUsingTypeRow{ID: i.ID, Title: i.Title, StartDate: i.StartDate, EndDate: i.EndDate}
}

// sortItems orders like ORDER BY start_date, start_time NULLS LAST, id.
func sortItems(items []db.Item) {
	sort.Slice(items, func(i, j int) bool {
		a, b := items[i], items[j]
		if !a.StartDate.Time.Equal(b.StartDate.Time) {
			return a.StartDate.Time.Before(b.StartDate.Time)
		}
		if a.StartTime.Valid != b.StartTime.Valid {
			return a.StartTime.Valid
		}
		if a.StartTime.Valid && a.StartTime.Microseconds != b.StartTime.Microseconds {
			return a.StartTime.Microseconds < b.StartTime.Microseconds
		}
		return a.ID < b.ID
	})
}

func (s *fakeStore) tripItemsLocked(tripID int64, keep func(db.Item) bool) []db.Item {
	out := []db.Item{}
	for _, it := range s.items {
		if it.TripID == tripID && keep(it) {
			out = append(out, it)
		}
	}
	sortItems(out)
	return out
}

func (s *fakeStore) ListItems(_ context.Context, tripID int64) ([]db.Item, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failItemStore != nil {
		return nil, s.failItemStore
	}
	return s.tripItemsLocked(tripID, func(db.Item) bool { return true }), nil
}

func (s *fakeStore) GetItem(_ context.Context, arg db.GetItemParams) (db.Item, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failItemStore != nil {
		return db.Item{}, s.failItemStore
	}
	for _, it := range s.items {
		if it.TripID == arg.TripID && it.ID == arg.ID {
			return it, nil
		}
	}
	return db.Item{}, pgx.ErrNoRows
}

func (s *fakeStore) CountItems(_ context.Context, tripID int64) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failItemStore != nil {
		return 0, s.failItemStore
	}
	return int64(len(s.tripItemsLocked(tripID, func(db.Item) bool { return true }))), nil
}

func (s *fakeStore) ListItemsUsingType(_ context.Context, arg db.ListItemsUsingTypeParams) ([]db.ListItemsUsingTypeRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failItemStore != nil {
		return nil, s.failItemStore
	}
	out := []db.ListItemsUsingTypeRow{}
	for _, it := range s.tripItemsLocked(arg.TripID, func(it db.Item) bool {
		return arg.CustomTypeID.Valid && it.CustomTypeID.Valid && it.CustomTypeID.Int64 == arg.CustomTypeID.Int64
	}) {
		out = append(out, itemRefRow(it))
	}
	return out, nil
}

// ListItemsOutsideDates is the strand query: start before the range, or the end (or the start when open-ended) after it.
func (s *fakeStore) ListItemsOutsideDates(_ context.Context, arg db.ListItemsOutsideDatesParams) ([]db.ListItemsOutsideDatesRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failItemStore != nil {
		return nil, s.failItemStore
	}
	out := []db.ListItemsOutsideDatesRow{}
	for _, it := range s.tripItemsLocked(arg.TripID, func(it db.Item) bool {
		last := it.StartDate
		if it.EndDate.Valid {
			last = it.EndDate
		}
		return it.StartDate.Time.Before(arg.StartDate.Time) || last.Time.After(arg.EndDate.Time)
	}) {
		r := itemRefRow(it)
		out = append(out, db.ListItemsOutsideDatesRow{ID: r.ID, Title: r.Title, StartDate: r.StartDate, EndDate: r.EndDate})
	}
	return out, nil
}

func (s *fakeStore) InsertItem(_ context.Context, arg db.InsertItemParams) (db.Item, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, _, err := s.insertItemLocked(arg)
	return row, err
}

func (s *fakeStore) insertItemLocked(arg db.InsertItemParams) (db.Item, undo, error) {
	if s.failItemStore != nil {
		return db.Item{}, nil, s.failItemStore
	}
	s.nextItemID++
	it := db.Item{ID: s.nextItemID, TripID: arg.TripID, Type: arg.Type, CustomTypeID: arg.CustomTypeID, Title: arg.Title,
		StartDate: arg.StartDate, StartTime: arg.StartTime, Slot: arg.Slot, TimeZone: arg.TimeZone, EndDate: arg.EndDate,
		EndTime: arg.EndTime, EndTimeZone: arg.EndTimeZone, ConfirmationNumber: arg.ConfirmationNumber, Address: arg.Address,
		Link: arg.Link, Cost: arg.Cost, Notes: arg.Notes, Version: 1, CreatedAt: now(), UpdatedAt: now()}
	s.items = append(s.items, it)
	return it, func() { s.removeItemLocked(it.ID) }, nil
}

func (s *fakeStore) removeItemLocked(id int64) {
	for i, it := range s.items {
		if it.ID == id {
			s.items = append(s.items[:i], s.items[i+1:]...)
			return
		}
	}
}

func (s *fakeStore) UpdateItemVersioned(_ context.Context, arg db.UpdateItemVersionedParams) (db.Item, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, _, err := s.updateItemLocked(arg)
	return row, err
}

// updateItemLocked is the version-matched UPDATE: no row at the expected version in this trip is pgx.ErrNoRows.
func (s *fakeStore) updateItemLocked(arg db.UpdateItemVersionedParams) (db.Item, undo, error) {
	if s.failItemStore != nil {
		return db.Item{}, nil, s.failItemStore
	}
	for i, it := range s.items {
		if it.ID != arg.ID || it.TripID != arg.TripID || it.Version != arg.ExpectedVersion {
			continue
		}
		prev := it
		it.Type, it.CustomTypeID, it.Title, it.StartDate, it.StartTime, it.Slot = arg.Type, arg.CustomTypeID, arg.Title, arg.StartDate, arg.StartTime, arg.Slot
		it.TimeZone, it.EndDate, it.EndTime, it.EndTimeZone = arg.TimeZone, arg.EndDate, arg.EndTime, arg.EndTimeZone
		it.ConfirmationNumber, it.Address, it.Link, it.Cost, it.Notes = arg.ConfirmationNumber, arg.Address, arg.Link, arg.Cost, arg.Notes
		it.Version++
		it.UpdatedAt = now()
		s.items[i] = it
		return it, func() {
			for j := range s.items {
				if s.items[j].ID == prev.ID {
					s.items[j] = prev
				}
			}
		}, nil
	}
	return db.Item{}, nil, pgx.ErrNoRows
}

func (s *fakeStore) DeleteItem(_ context.Context, arg db.DeleteItemParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteItemLocked(arg)
	return n, err
}

func (s *fakeStore) deleteItemLocked(arg db.DeleteItemParams) (int64, undo, error) {
	if s.failItemStore != nil {
		return 0, nil, s.failItemStore
	}
	for _, it := range s.items {
		if it.ID != arg.ID || it.TripID != arg.TripID {
			continue
		}
		// The ideas' composite FK is NO ACTION: an item that still has ideas cannot be deleted (re-attach them first).
		for _, i := range s.ideas {
			if i.TripID == it.TripID && i.ItemID.Valid && i.ItemID.Int64 == it.ID {
				return 0, nil, errItemHasIdeas
			}
		}
		// The conversion record cascades with its item.
		var goneConvs []db.IdeaConversion
		for _, c := range s.conversions {
			if c.ItemID == it.ID && c.TripID == it.TripID {
				goneConvs = append(goneConvs, c)
			}
		}
		for _, c := range goneConvs {
			s.removeConversionLocked(c.ItemID)
		}
		// The option row and the marks cascade with the item too.
		undoChoiceData := s.cascadeItemDeleteLocked(it.TripID, it.ID)
		undoTodoLinks := s.setNullItemTodosLocked(it.TripID, it.ID) // ON DELETE SET NULL (item_id): the to-do stays
		s.removeItemLocked(it.ID)
		return 1, func() {
			s.items = append(s.items, it)
			s.conversions = append(s.conversions, goneConvs...)
			undoChoiceData()
			undoTodoLinks()
		}, nil
	}
	return 0, nil, nil
}

// ---- test accessors and seeds ---------------------------------------------------------------------------------------------

// customTypeRows returns a copy of the stored custom types, ordered by id.
func (s *fakeStore) customTypeRows() []db.CustomType {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]db.CustomType{}, s.customTypes...)
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// itemRows returns a copy of the stored items, ordered by id.
func (s *fakeStore) itemRows() []db.Item {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]db.Item{}, s.items...)
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// seedCustomType stores a custom type as given and returns its id. A zero ID gets the next one; a zero Version becomes 1.
func (s *fakeStore) seedCustomType(t db.CustomType) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if t.ID == 0 {
		s.nextTypeID++
		t.ID = s.nextTypeID
	} else if t.ID > s.nextTypeID {
		s.nextTypeID = t.ID
	}
	if t.Version == 0 {
		t.Version = 1
	}
	s.customTypes = append(s.customTypes, t)
	return t.ID
}

// seedItem stores an item as given and returns its id. A zero ID gets the next one; a zero Version becomes 1.
func (s *fakeStore) seedItem(it db.Item) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if it.ID == 0 {
		s.nextItemID++
		it.ID = s.nextItemID
	} else if it.ID > s.nextItemID {
		s.nextItemID = it.ID
	}
	if it.Version == 0 {
		it.Version = 1
	}
	s.items = append(s.items, it)
	return it.ID
}

// ---- transaction view: every write records its undo ---------------------------------------------------------------------

func (t *txStore) InsertCustomType(_ context.Context, arg db.InsertCustomTypeParams) (db.CustomType, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	row, u, err := t.insertCustomTypeLocked(arg)
	t.record(u)
	return row, err
}

func (t *txStore) UpdateCustomTypeVersioned(_ context.Context, arg db.UpdateCustomTypeVersionedParams) (db.CustomType, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	row, u, err := t.updateCustomTypeLocked(arg)
	t.record(u)
	return row, err
}

func (t *txStore) DeleteCustomType(_ context.Context, arg db.DeleteCustomTypeParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteCustomTypeLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) InsertItem(_ context.Context, arg db.InsertItemParams) (db.Item, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	row, u, err := t.insertItemLocked(arg)
	t.record(u)
	return row, err
}

func (t *txStore) UpdateItemVersioned(_ context.Context, arg db.UpdateItemVersionedParams) (db.Item, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	row, u, err := t.updateItemLocked(arg)
	t.record(u)
	return row, err
}

func (t *txStore) DeleteItem(_ context.Context, arg db.DeleteItemParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteItemLocked(arg)
	t.record(u)
	return n, err
}
