package app

import (
	"context"
	"errors"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// ---- ideas and conversion records on the live store (each call takes mu for itself) -------------------------------------
// Table constraints (CHECKs, the attachment rule, the composite FKs to the trip's own items and custom types) are NOT
// mirrored here: test_image.sh proves them against real Postgres, so handler tests must validate in Go. The exceptions are
// the two deletes that Postgres refuses while an idea references the row: an item with ideas (the NO ACTION FK) and a
// custom type used by an idea, which the fake refuses at the statement (stricter than the deferred FK, as for items), so a
// service that skips its re-attach or its in-use check fails a Go test. A deleted item takes its conversion row with it
// (ON DELETE CASCADE), and a trip delete cascades ideas and conversions (fakes_trips_test.go). Every query is scoped by
// trip id, as in SQL. failIdeaStore fails every query of both tables. A delete's undo appends, so readers must sort (all do).

var (
	errItemHasIdeas = errors.New("fake: item is still referenced by an idea")

	// errIdeaConversionExists is what the real primary key on idea_conversions(item_id) returns for a second record.
	errIdeaConversionExists = &pgconn.PgError{Code: "23505", ConstraintName: "idea_conversions_pkey"}
)

// sortIdeas orders like ORDER BY created_at, id.
func sortIdeas(ideas []db.Idea) {
	sort.Slice(ideas, func(i, j int) bool {
		a, b := ideas[i], ideas[j]
		if !a.CreatedAt.Time.Equal(b.CreatedAt.Time) {
			return a.CreatedAt.Time.Before(b.CreatedAt.Time)
		}
		return a.ID < b.ID
	})
}

func (s *fakeStore) tripIdeasLocked(tripID int64, keep func(db.Idea) bool) []db.Idea {
	out := []db.Idea{}
	for _, i := range s.ideas {
		if i.TripID == tripID && keep(i) {
			out = append(out, i)
		}
	}
	sortIdeas(out)
	return out
}

func (s *fakeStore) ListIdeas(_ context.Context, tripID int64) ([]db.Idea, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failIdeaStore != nil {
		return nil, s.failIdeaStore
	}
	return s.tripIdeasLocked(tripID, func(db.Idea) bool { return true }), nil
}

func (s *fakeStore) GetIdea(_ context.Context, arg db.GetIdeaParams) (db.Idea, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failIdeaStore != nil {
		return db.Idea{}, s.failIdeaStore
	}
	for _, i := range s.ideas {
		if i.TripID == arg.TripID && i.ID == arg.ID {
			return i, nil
		}
	}
	return db.Idea{}, pgx.ErrNoRows
}

func (s *fakeStore) CountIdeas(_ context.Context, tripID int64) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failIdeaStore != nil {
		return 0, s.failIdeaStore
	}
	return int64(len(s.tripIdeasLocked(tripID, func(db.Idea) bool { return true }))), nil
}

func (s *fakeStore) ListIdeasUsingType(_ context.Context, arg db.ListIdeasUsingTypeParams) ([]db.ListIdeasUsingTypeRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failIdeaStore != nil {
		return nil, s.failIdeaStore
	}
	out := []db.ListIdeasUsingTypeRow{}
	for _, i := range s.tripIdeasLocked(arg.TripID, func(i db.Idea) bool {
		return arg.CustomTypeID.Valid && i.CustomTypeID.Valid && i.CustomTypeID.Int64 == arg.CustomTypeID.Int64
	}) {
		out = append(out, db.ListIdeasUsingTypeRow{ID: i.ID, Title: i.Title, Day: i.Day})
	}
	return out, nil
}

// ListIdeasOutsideDates is the strand query: day ideas strictly before the start or after the end, ordered by day, id.
func (s *fakeStore) ListIdeasOutsideDates(_ context.Context, arg db.ListIdeasOutsideDatesParams) ([]db.ListIdeasOutsideDatesRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failIdeaStore != nil {
		return nil, s.failIdeaStore
	}
	rows := s.tripIdeasLocked(arg.TripID, func(i db.Idea) bool {
		return i.Day.Valid && (i.Day.Time.Before(arg.StartDate.Time) || i.Day.Time.After(arg.EndDate.Time))
	})
	sort.Slice(rows, func(a, b int) bool {
		if !rows[a].Day.Time.Equal(rows[b].Day.Time) {
			return rows[a].Day.Time.Before(rows[b].Day.Time)
		}
		return rows[a].ID < rows[b].ID
	})
	out := []db.ListIdeasOutsideDatesRow{}
	for _, i := range rows {
		out = append(out, db.ListIdeasOutsideDatesRow{ID: i.ID, Title: i.Title, Day: i.Day})
	}
	return out, nil
}

// ListIdeaAuthorNames returns each distinct author of the trip's ideas that has a non-empty display name, by email.
func (s *fakeStore) ListIdeaAuthorNames(_ context.Context, tripID int64) ([]db.ListIdeaAuthorNamesRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failIdeaStore != nil {
		return nil, s.failIdeaStore
	}
	if s.failIdeaAuthorNames != nil {
		return nil, s.failIdeaAuthorNames
	}
	seen := map[string]bool{}
	out := []db.ListIdeaAuthorNamesRow{}
	for _, i := range s.tripIdeasLocked(tripID, func(i db.Idea) bool { return i.AuthorEmail.Valid }) {
		email := strings.ToLower(i.AuthorEmail.String)
		if seen[email] {
			continue
		}
		seen[email] = true
		if p, ok := s.personSettings[email]; ok && p.DisplayName != "" {
			out = append(out, db.ListIdeaAuthorNamesRow{Email: email, DisplayName: p.DisplayName})
		}
	}
	sort.Slice(out, func(a, b int) bool { return out[a].Email < out[b].Email })
	return out, nil
}

func (s *fakeStore) InsertIdea(_ context.Context, arg db.InsertIdeaParams) (db.Idea, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, _, err := s.insertIdeaLocked(arg)
	return row, err
}

func (s *fakeStore) insertIdeaLocked(arg db.InsertIdeaParams) (db.Idea, undo, error) {
	if s.failIdeaStore != nil {
		return db.Idea{}, nil, s.failIdeaStore
	}
	s.nextIdeaID++
	i := db.Idea{ID: s.nextIdeaID, TripID: arg.TripID, Type: arg.Type, CustomTypeID: arg.CustomTypeID, Title: arg.Title,
		Note: arg.Note, ItemID: arg.ItemID, Day: arg.Day, AuthorEmail: arg.AuthorEmail, Version: 1, CreatedAt: now(), UpdatedAt: now()}
	s.ideas = append(s.ideas, i)
	return i, func() { s.removeIdeaLocked(i.ID) }, nil
}

func (s *fakeStore) InsertIdeaWithID(_ context.Context, arg db.InsertIdeaWithIDParams) (db.Idea, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, _, err := s.insertIdeaWithIDLocked(arg)
	return row, err
}

// insertIdeaWithIDLocked stores the idea under the given id and version; a taken id is the primary key violation.
func (s *fakeStore) insertIdeaWithIDLocked(arg db.InsertIdeaWithIDParams) (db.Idea, undo, error) {
	if s.failIdeaStore != nil {
		return db.Idea{}, nil, s.failIdeaStore
	}
	if s.failInsertIdeaWithID != nil {
		return db.Idea{}, nil, s.failInsertIdeaWithID
	}
	for _, i := range s.ideas {
		if i.ID == arg.ID {
			return db.Idea{}, nil, &pgconn.PgError{Code: "23505", ConstraintName: "ideas_pkey"}
		}
	}
	if arg.ID > s.nextIdeaID {
		s.nextIdeaID = arg.ID
	}
	i := db.Idea{ID: arg.ID, TripID: arg.TripID, Type: arg.Type, CustomTypeID: arg.CustomTypeID, Title: arg.Title,
		Note: arg.Note, ItemID: arg.ItemID, Day: arg.Day, AuthorEmail: arg.AuthorEmail, Version: arg.Version, CreatedAt: now(), UpdatedAt: now()}
	s.ideas = append(s.ideas, i)
	return i, func() { s.removeIdeaLocked(i.ID) }, nil
}

func (s *fakeStore) removeIdeaLocked(id int64) {
	for i, idea := range s.ideas {
		if idea.ID == id {
			s.ideas = append(s.ideas[:i], s.ideas[i+1:]...)
			return
		}
	}
}

func (s *fakeStore) UpdateIdeaVersioned(_ context.Context, arg db.UpdateIdeaVersionedParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.updateIdeaLocked(arg)
	return n, err
}

// updateIdeaLocked is the version-matched UPDATE: no row at the expected version in this trip changes 0 rows.
func (s *fakeStore) updateIdeaLocked(arg db.UpdateIdeaVersionedParams) (int64, undo, error) {
	if s.failIdeaStore != nil {
		return 0, nil, s.failIdeaStore
	}
	for k, i := range s.ideas {
		if i.ID != arg.ID || i.TripID != arg.TripID || i.Version != arg.ExpectedVersion {
			continue
		}
		prev := i
		i.Type, i.CustomTypeID, i.Title, i.Note, i.ItemID, i.Day = arg.Type, arg.CustomTypeID, arg.Title, arg.Note, arg.ItemID, arg.Day
		i.Version++
		i.UpdatedAt = now()
		s.ideas[k] = i
		return 1, func() { s.restoreIdeaLocked(prev) }, nil
	}
	return 0, nil, nil
}

// restoreIdeaLocked puts a previous copy of an idea back over the stored one with the same id.
func (s *fakeStore) restoreIdeaLocked(prev db.Idea) {
	for j := range s.ideas {
		if s.ideas[j].ID == prev.ID {
			s.ideas[j] = prev
		}
	}
}

func (s *fakeStore) DeleteIdea(_ context.Context, arg db.DeleteIdeaParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteIdeaLocked(arg)
	return n, err
}

func (s *fakeStore) deleteIdeaLocked(arg db.DeleteIdeaParams) (int64, undo, error) {
	if s.failIdeaStore != nil {
		return 0, nil, s.failIdeaStore
	}
	if s.failDeleteIdea != nil {
		return 0, nil, s.failDeleteIdea
	}
	for _, i := range s.ideas {
		if i.ID == arg.ID && i.TripID == arg.TripID {
			undoMarks := s.cascadeIdeaDeleteLocked(i.TripID, i.ID) // the idea's marks cascade with it
			s.removeIdeaLocked(i.ID)
			return 1, func() {
				s.ideas = append(s.ideas, i)
				undoMarks()
			}, nil
		}
	}
	return 0, nil, nil
}

func (s *fakeStore) ReattachItemIdeas(_ context.Context, arg db.ReattachItemIdeasParams) ([]db.Idea, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, _, err := s.reattachItemIdeasLocked(arg)
	return rows, err
}

// reattachItemIdeasLocked moves every idea attached to the item to the given day and bumps its version.
func (s *fakeStore) reattachItemIdeasLocked(arg db.ReattachItemIdeasParams) ([]db.Idea, undo, error) {
	if s.failIdeaStore != nil {
		return nil, nil, s.failIdeaStore
	}
	var prevs, out []db.Idea
	for k, i := range s.ideas {
		if i.TripID != arg.TripID || !i.ItemID.Valid || !arg.ItemID.Valid || i.ItemID.Int64 != arg.ItemID.Int64 {
			continue
		}
		prevs = append(prevs, i)
		i.ItemID.Valid, i.ItemID.Int64 = false, 0
		i.Day = arg.StartDate
		i.Version++
		i.UpdatedAt = now()
		s.ideas[k] = i
		out = append(out, i)
	}
	sortIdeas(out)
	return out, func() {
		for _, p := range prevs {
			s.restoreIdeaLocked(p)
		}
	}, nil
}

func (s *fakeStore) ClearIdeaAuthor(_ context.Context, arg db.ClearIdeaAuthorParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.clearIdeaAuthorLocked(arg)
	return n, err
}

// clearIdeaAuthorLocked nulls the author of the trip's ideas and conversion records written by the email (any case).
func (s *fakeStore) clearIdeaAuthorLocked(arg db.ClearIdeaAuthorParams) (int64, undo, error) {
	if s.failIdeaStore != nil {
		return 0, nil, s.failIdeaStore
	}
	var n int64
	var prevIdeas []db.Idea
	var prevConvs []db.IdeaConversion
	for k, i := range s.ideas {
		if i.TripID == arg.TripID && i.AuthorEmail.Valid && strings.EqualFold(i.AuthorEmail.String, arg.Email) {
			prevIdeas = append(prevIdeas, i)
			i.AuthorEmail.Valid, i.AuthorEmail.String = false, ""
			s.ideas[k] = i
			n++
		}
	}
	for k, c := range s.conversions {
		if c.TripID == arg.TripID && c.AuthorEmail.Valid && strings.EqualFold(c.AuthorEmail.String, arg.Email) {
			prevConvs = append(prevConvs, c)
			c.AuthorEmail.Valid, c.AuthorEmail.String = false, ""
			s.conversions[k] = c
			n++
		}
	}
	return n, func() {
		for _, p := range prevIdeas {
			s.restoreIdeaLocked(p)
		}
		for _, p := range prevConvs {
			for j := range s.conversions {
				if s.conversions[j].ItemID == p.ItemID {
					s.conversions[j] = p
				}
			}
		}
	}, nil
}

func (s *fakeStore) InsertIdeaConversion(_ context.Context, arg db.InsertIdeaConversionParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.insertIdeaConversionLocked(arg)
	return err
}

func (s *fakeStore) insertIdeaConversionLocked(arg db.InsertIdeaConversionParams) (undo, error) {
	if s.failIdeaStore != nil {
		return nil, s.failIdeaStore
	}
	if s.failInsertConversion != nil {
		return nil, s.failInsertConversion
	}
	for _, c := range s.conversions {
		if c.ItemID == arg.ItemID {
			return nil, errIdeaConversionExists
		}
	}
	c := db.IdeaConversion{ItemID: arg.ItemID, TripID: arg.TripID, ItemVersion: arg.ItemVersion, IdeaID: arg.IdeaID,
		IdeaVersion: arg.IdeaVersion, Type: arg.Type, CustomTypeID: arg.CustomTypeID, Title: arg.Title, Note: arg.Note,
		AnchorItemID: arg.AnchorItemID, AnchorDay: arg.AnchorDay, WasAnytime: arg.WasAnytime, AuthorEmail: arg.AuthorEmail,
		CreatedAt: now()}
	s.conversions = append(s.conversions, c)
	return func() { s.removeConversionLocked(c.ItemID) }, nil
}

func (s *fakeStore) removeConversionLocked(itemID int64) {
	for i, c := range s.conversions {
		if c.ItemID == itemID {
			s.conversions = append(s.conversions[:i], s.conversions[i+1:]...)
			return
		}
	}
}

func (s *fakeStore) GetIdeaConversion(_ context.Context, arg db.GetIdeaConversionParams) (db.IdeaConversion, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failIdeaStore != nil {
		return db.IdeaConversion{}, s.failIdeaStore
	}
	for _, c := range s.conversions {
		if c.TripID == arg.TripID && c.ItemID == arg.ItemID {
			return c, nil
		}
	}
	return db.IdeaConversion{}, pgx.ErrNoRows
}

// ---- test accessors and seeds -------------------------------------------------------------------------------------------

// ideaRows returns a copy of the stored ideas, ordered by id.
func (s *fakeStore) ideaRows() []db.Idea {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]db.Idea{}, s.ideas...)
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// conversionRows returns a copy of the stored idea_conversions rows, ordered by item id.
func (s *fakeStore) conversionRows() []db.IdeaConversion {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]db.IdeaConversion{}, s.conversions...)
	sort.Slice(out, func(i, j int) bool { return out[i].ItemID < out[j].ItemID })
	return out
}

// seedIdea stores an idea as given and returns its id. A zero ID gets the next one; a zero Version becomes 1.
func (s *fakeStore) seedIdea(i db.Idea) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if i.ID == 0 {
		s.nextIdeaID++
		i.ID = s.nextIdeaID
	} else if i.ID > s.nextIdeaID {
		s.nextIdeaID = i.ID
	}
	if i.Version == 0 {
		i.Version = 1
	}
	s.ideas = append(s.ideas, i)
	return i.ID
}

// seedConversion stores an idea_conversions row as given.
func (s *fakeStore) seedConversion(c db.IdeaConversion) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.conversions = append(s.conversions, c)
}

// ---- transaction view: every write records its undo ---------------------------------------------------------------------

func (t *txStore) InsertIdea(_ context.Context, arg db.InsertIdeaParams) (db.Idea, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	row, u, err := t.insertIdeaLocked(arg)
	t.record(u)
	return row, err
}

func (t *txStore) InsertIdeaWithID(_ context.Context, arg db.InsertIdeaWithIDParams) (db.Idea, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	row, u, err := t.insertIdeaWithIDLocked(arg)
	t.record(u)
	return row, err
}

func (t *txStore) UpdateIdeaVersioned(_ context.Context, arg db.UpdateIdeaVersionedParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.updateIdeaLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) DeleteIdea(_ context.Context, arg db.DeleteIdeaParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteIdeaLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) ReattachItemIdeas(_ context.Context, arg db.ReattachItemIdeasParams) ([]db.Idea, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	rows, u, err := t.reattachItemIdeasLocked(arg)
	t.record(u)
	return rows, err
}

func (t *txStore) ClearIdeaAuthor(_ context.Context, arg db.ClearIdeaAuthorParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.clearIdeaAuthorLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) InsertIdeaConversion(_ context.Context, arg db.InsertIdeaConversionParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.insertIdeaConversionLocked(arg)
	t.record(u)
	return err
}
