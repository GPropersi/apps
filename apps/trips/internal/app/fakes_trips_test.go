package app

import (
	"context"
	"sort"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// ---- trips, trip members and person settings on the live store (each call takes mu for itself) -----------------------
// Table constraints (one owner per trip, the (trip_id, email) key, role and colour CHECKs, lowercase emails) are NOT
// mirrored here: test_image.sh proves them against real Postgres, so handler tests must validate in Go. failTripStore
// also fails UpsertPersonSettings. The tx view's per-trip lock is taken even for a missing row (Postgres locks nothing
// then), and a delete's undo appends, so readers must sort (all do).

// LockPersonTrips outside a transaction has nothing to hold; the transaction view takes the real per-person lock.
func (s *fakeStore) LockPersonTrips(context.Context, string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.failTripStore
}

func (s *fakeStore) InsertTrip(_ context.Context, arg db.InsertTripParams) (db.Trip, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTripStore != nil {
		return db.Trip{}, s.failTripStore
	}
	row, _ := s.insertTripLocked(arg)
	return row, nil
}

func (s *fakeStore) insertTripLocked(arg db.InsertTripParams) (db.Trip, undo) {
	s.nextTripID++
	now := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
	t := db.Trip{ID: s.nextTripID, Name: arg.Name, StartDate: arg.StartDate, EndDate: arg.EndDate, TimeZone: arg.TimeZone,
		Status: "active", Version: 1, CreatedAt: now, UpdatedAt: now}
	s.trips = append(s.trips, t)
	return t, func() { s.removeTripLocked(t.ID) }
}

func (s *fakeStore) removeTripLocked(id int64) {
	for i, t := range s.trips {
		if t.ID == id {
			s.trips = append(s.trips[:i], s.trips[i+1:]...)
			return
		}
	}
}

func (s *fakeStore) InsertTripMember(_ context.Context, arg db.InsertTripMemberParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failInsertTripMember != nil {
		return s.failInsertTripMember
	}
	s.insertTripMemberLocked(arg)
	return nil
}

func (s *fakeStore) insertTripMemberLocked(arg db.InsertTripMemberParams) undo {
	m := db.TripMember{TripID: arg.TripID, Email: arg.Email, Role: arg.Role, CreatedAt: pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}}
	s.tripMembers = append(s.tripMembers, m)
	armed := s.failListAfterInsert != nil
	if armed {
		s.failListTripMembers = s.failListAfterInsert
	}
	return func() {
		s.removeTripMemberLocked(m.TripID, m.Email)
		if armed {
			s.failListTripMembers = nil
		}
	}
}

func (s *fakeStore) removeTripMemberLocked(tripID int64, email string) {
	for i, m := range s.tripMembers {
		if m.TripID == tripID && m.Email == email {
			s.tripMembers = append(s.tripMembers[:i], s.tripMembers[i+1:]...)
			return
		}
	}
}

func (s *fakeStore) CountOwnedTrips(_ context.Context, email string) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTripStore != nil {
		return 0, s.failTripStore
	}
	var n int64
	for _, m := range s.tripMembers {
		if m.Email == email && m.Role == "owner" {
			n++
		}
	}
	return n, nil
}

// tripForMemberLocked is the join of trips and the caller's trip_members row.
func (s *fakeStore) tripForMemberLocked(tripID int64, email string) (db.Trip, string, bool) {
	for _, m := range s.tripMembers {
		if m.TripID != tripID || m.Email != email {
			continue
		}
		for _, t := range s.trips {
			if t.ID == tripID {
				return t, m.Role, true
			}
		}
	}
	return db.Trip{}, "", false
}

func (s *fakeStore) GetTripForMember(_ context.Context, arg db.GetTripForMemberParams) (db.GetTripForMemberRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTripStore != nil {
		return db.GetTripForMemberRow{}, s.failTripStore
	}
	t, role, ok := s.tripForMemberLocked(arg.TripID, arg.Email)
	if !ok {
		return db.GetTripForMemberRow{}, pgx.ErrNoRows
	}
	return db.GetTripForMemberRow{Trip: t, Role: role}, nil
}

// GetTripForMemberForUpdate outside a transaction takes no lock; the transaction view holds the per-trip lock.
func (s *fakeStore) GetTripForMemberForUpdate(_ context.Context, arg db.GetTripForMemberForUpdateParams) (db.GetTripForMemberForUpdateRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.getForUpdateLocked(arg)
}

func (s *fakeStore) getForUpdateLocked(arg db.GetTripForMemberForUpdateParams) (db.GetTripForMemberForUpdateRow, error) {
	if s.failTripStore != nil {
		return db.GetTripForMemberForUpdateRow{}, s.failTripStore
	}
	t, role, ok := s.tripForMemberLocked(arg.TripID, arg.Email)
	if !ok {
		return db.GetTripForMemberForUpdateRow{}, pgx.ErrNoRows
	}
	return db.GetTripForMemberForUpdateRow{Trip: t, Role: role}, nil
}

func (s *fakeStore) ListActiveTripsForMember(_ context.Context, email string) ([]db.ListActiveTripsForMemberRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTripStore != nil {
		return nil, s.failTripStore
	}
	out := []db.ListActiveTripsForMemberRow{}
	for _, m := range s.tripMembers {
		if m.Email != email {
			continue
		}
		for _, t := range s.trips {
			if t.ID == m.TripID && t.Status == "active" {
				out = append(out, db.ListActiveTripsForMemberRow{Trip: t, Role: m.Role})
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i].Trip, out[j].Trip
		if !a.StartDate.Time.Equal(b.StartDate.Time) {
			return a.StartDate.Time.Before(b.StartDate.Time)
		}
		return a.ID < b.ID
	})
	return out, nil
}

func (s *fakeStore) UpdateTripVersioned(_ context.Context, arg db.UpdateTripVersionedParams) (db.Trip, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, _, err := s.updateTripLocked(arg)
	return row, err
}

// updateTripLocked is the version-matched UPDATE: no row at the expected version is pgx.ErrNoRows (a :one query).
func (s *fakeStore) updateTripLocked(arg db.UpdateTripVersionedParams) (db.Trip, undo, error) {
	if s.failTripStore != nil {
		return db.Trip{}, nil, s.failTripStore
	}
	if s.failUpdateTrip != nil {
		return db.Trip{}, nil, s.failUpdateTrip
	}
	for i, t := range s.trips {
		if t.ID != arg.ID || t.Version != arg.ExpectedVersion {
			continue
		}
		prev := t
		t.Name, t.StartDate, t.EndDate, t.TimeZone = arg.Name, arg.StartDate, arg.EndDate, arg.TimeZone
		t.Version++
		t.UpdatedAt = pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
		s.trips[i] = t
		return t, func() {
			for j := range s.trips {
				if s.trips[j].ID == prev.ID {
					s.trips[j] = prev
				}
			}
		}, nil
	}
	return db.Trip{}, nil, pgx.ErrNoRows
}

func (s *fakeStore) DeleteTrip(_ context.Context, id int64) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteTripLocked(id)
	return n, err
}

// deleteTripLocked deletes the trip and cascades to its members, items, custom types, ideas and conversion records; the
// undo restores them all.
func (s *fakeStore) deleteTripLocked(id int64) (int64, undo, error) {
	if s.failTripStore != nil {
		return 0, nil, s.failTripStore
	}
	if s.failDeleteTrip != nil {
		return 0, nil, s.failDeleteTrip
	}
	if s.deleteTripNoRows {
		return 0, nil, nil
	}
	for _, t := range s.trips {
		if t.ID != id {
			continue
		}
		var gone []db.TripMember
		kept := s.tripMembers[:0:0]
		for _, m := range s.tripMembers {
			if m.TripID == id {
				gone = append(gone, m)
			} else {
				kept = append(kept, m)
			}
		}
		s.tripMembers = kept
		// The cascade also removes the trip's items and custom types, whatever references what.
		var goneItems []db.Item
		keptItems := s.items[:0:0]
		for _, it := range s.items {
			if it.TripID == id {
				goneItems = append(goneItems, it)
			} else {
				keptItems = append(keptItems, it)
			}
		}
		s.items = keptItems
		var goneTypes []db.CustomType
		keptTypes := s.customTypes[:0:0]
		for _, ct := range s.customTypes {
			if ct.TripID == id {
				goneTypes = append(goneTypes, ct)
			} else {
				keptTypes = append(keptTypes, ct)
			}
		}
		s.customTypes = keptTypes
		// Ideas and conversion records cascade too (the ideas' NO ACTION FK holds only for a single-row item delete).
		var goneIdeas []db.Idea
		keptIdeas := s.ideas[:0:0]
		for _, i := range s.ideas {
			if i.TripID == id {
				goneIdeas = append(goneIdeas, i)
			} else {
				keptIdeas = append(keptIdeas, i)
			}
		}
		s.ideas = keptIdeas
		var goneConvs []db.IdeaConversion
		keptConvs := s.conversions[:0:0]
		for _, c := range s.conversions {
			if c.TripID == id {
				goneConvs = append(goneConvs, c)
			} else {
				keptConvs = append(keptConvs, c)
			}
		}
		s.conversions = keptConvs
		undoChoiceData := s.cascadeTripDeleteLocked(id)    // choices, options and marks cascade too
		undoTodoData := s.cascadeTripDeleteTodosLocked(id) // to-dos, assignees and ticks cascade too
		s.removeTripLocked(id)
		return 1, func() {
			undoTodoData()
			undoChoiceData()
			s.ideas = append(s.ideas, goneIdeas...)
			s.conversions = append(s.conversions, goneConvs...)
			s.trips = append(s.trips, t)
			s.tripMembers = append(s.tripMembers, gone...)
			s.items = append(s.items, goneItems...)
			s.customTypes = append(s.customTypes, goneTypes...)
		}, nil
	}
	return 0, nil, nil
}

func (s *fakeStore) GetPersonSettings(_ context.Context, email string) (db.PersonSetting, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failGetSettings != nil {
		return db.PersonSetting{}, s.failGetSettings
	}
	row, ok := s.personSettings[email]
	if !ok {
		return db.PersonSetting{}, pgx.ErrNoRows
	}
	return row, nil
}

func (s *fakeStore) UpsertPersonSettings(_ context.Context, arg db.UpsertPersonSettingsParams) (db.PersonSetting, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTripStore != nil {
		return db.PersonSetting{}, s.failTripStore
	}
	row, _ := s.upsertSettingsLocked(arg)
	return row, nil
}

// upsertSettingsLocked mirrors the ON CONFLICT upsert: a NULL colour keeps the stored value, and inserts the default on
// a new email.
func (s *fakeStore) upsertSettingsLocked(arg db.UpsertPersonSettingsParams) (db.PersonSetting, undo) {
	prev, existed := s.personSettings[arg.Email]
	row := prev
	row.Email = arg.Email
	if !existed {
		row.ColorScheme = "confetti"
		row.SendHour = 7
		row.TimeZone = "America/Los_Angeles"
	}
	if arg.SendHour.Valid {
		row.SendHour = arg.SendHour.Int16
	}
	if arg.TimeZone.Valid {
		row.TimeZone = arg.TimeZone.String
	}
	if arg.ColorScheme.Valid {
		row.ColorScheme = arg.ColorScheme.String
	}
	if arg.DisplayName.Valid {
		row.DisplayName = arg.DisplayName.String
	}
	row.UpdatedAt = pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
	s.personSettings[arg.Email] = row
	return row, func() {
		if existed {
			s.personSettings[arg.Email] = prev
		} else {
			delete(s.personSettings, arg.Email)
		}
	}
}

// ---- test accessors and seeds -------------------------------------------------------------------------------------------

// tripRows returns a copy of the stored trips, ordered by id.
func (s *fakeStore) tripRows() []db.Trip {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]db.Trip{}, s.trips...)
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// tripMemberRows returns a copy of the stored trip_members rows, ordered by trip id then email.
func (s *fakeStore) tripMemberRows() []db.TripMember {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]db.TripMember{}, s.tripMembers...)
	sort.Slice(out, func(i, j int) bool {
		if out[i].TripID != out[j].TripID {
			return out[i].TripID < out[j].TripID
		}
		return out[i].Email < out[j].Email
	})
	return out
}

// seedTrip stores a trip as given (any status, including draft, and any version) and returns its id. A zero ID gets the
// next one; an empty Name/TimeZone/Version is left as the test set it.
func (s *fakeStore) seedTrip(t db.Trip) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if t.ID == 0 {
		s.nextTripID++
		t.ID = s.nextTripID
	} else if t.ID > s.nextTripID {
		s.nextTripID = t.ID
	}
	s.trips = append(s.trips, t)
	return t.ID
}

// seedTripMember stores a trip_members row with any role string, including unknown ones.
func (s *fakeStore) seedTripMember(tripID int64, email, role string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tripMembers = append(s.tripMembers, db.TripMember{TripID: tripID, Email: email, Role: role})
}

// ---- transaction view ---------------------------------------------------------------------------------------------------

// acquire takes the named transaction lock (ctx-aware, the same lock map as LockNotifsEmail) and holds it until InTx
// returns; a second call for the same key in one transaction is a no-op.
func (t *txStore) acquire(ctx context.Context, key string) error {
	if _, ok := t.held[key]; ok {
		return nil
	}
	ch := t.emailLock(key)
	select {
	case ch <- struct{}{}:
		t.held[key] = ch
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// LockPersonTrips takes the per-person lock, keyed 'trips:' + email like the SQL hashtext prefix, so it never collides
// with the notifs namespace (a bare email).
func (t *txStore) LockPersonTrips(ctx context.Context, email string) error {
	t.mu.Lock()
	err := t.failTripStore
	t.mu.Unlock()
	if err != nil {
		return err
	}
	return t.acquire(ctx, "trips:"+email)
}

func (t *txStore) InsertTrip(_ context.Context, arg db.InsertTripParams) (db.Trip, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.failTripStore != nil {
		return db.Trip{}, t.failTripStore
	}
	row, u := t.insertTripLocked(arg)
	t.record(u)
	return row, nil
}

func (t *txStore) InsertTripMember(_ context.Context, arg db.InsertTripMemberParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.failInsertTripMember != nil {
		return t.failInsertTripMember
	}
	t.record(t.insertTripMemberLocked(arg))
	return nil
}

// GetTripForMemberForUpdate takes the per-trip lock ('trip:' + id) and holds it until InTx returns, as FOR UPDATE OF t
// does; it is taken before reading so a concurrent writer waits for the first transaction to finish.
func (t *txStore) GetTripForMemberForUpdate(ctx context.Context, arg db.GetTripForMemberForUpdateParams) (db.GetTripForMemberForUpdateRow, error) {
	t.mu.Lock()
	failErr := t.failTripStore
	t.mu.Unlock()
	if failErr != nil {
		return db.GetTripForMemberForUpdateRow{}, failErr
	}
	if err := t.acquire(ctx, "trip:"+strconv.FormatInt(arg.TripID, 10)); err != nil {
		return db.GetTripForMemberForUpdateRow{}, err
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.getForUpdateLocked(arg)
}

func (t *txStore) UpdateTripVersioned(_ context.Context, arg db.UpdateTripVersionedParams) (db.Trip, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	row, u, err := t.updateTripLocked(arg)
	t.record(u)
	return row, err
}

func (t *txStore) DeleteTrip(_ context.Context, id int64) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteTripLocked(id)
	t.record(u)
	return n, err
}

func (t *txStore) UpsertPersonSettings(_ context.Context, arg db.UpsertPersonSettingsParams) (db.PersonSetting, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.failTripStore != nil {
		return db.PersonSetting{}, t.failTripStore
	}
	row, u := t.upsertSettingsLocked(arg)
	t.record(u)
	return row, nil
}
