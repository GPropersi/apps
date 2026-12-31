package app

import (
	"context"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// ---- choices, their options and marks on the live store (each call takes mu for itself) ---------------------------------
// Table constraints (the composite FKs to the trip's own items, ideas and choices, the mark CHECKs) are NOT mirrored here:
// test_image.sh proves them against real Postgres, so handler tests must validate in Go. What IS mirrored: the primary key
// on choice_options(item_id) (a plan is in at most one choice), the idempotent InsertMark (ON CONFLICT DO NOTHING), the
// membership filter of every mark listing and count, and every cascade: a deleted choice takes its options, a deleted item
// its option row and marks, a deleted idea its marks, a deleted trip all of them (fakes_trips_test.go). Every query is
// scoped by trip id, as in SQL. failChoiceStore fails every query of the three tables. An undo re-appends, so readers sort.

// errChoiceOptionExists is what the real primary key on choice_options(item_id) returns for an item already in a choice.
var errChoiceOptionExists = &pgconn.PgError{Code: "23505", ConstraintName: "choice_options_pkey"}

func (s *fakeStore) ListChoices(_ context.Context, tripID int64) ([]db.Choice, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failChoiceStore != nil {
		return nil, s.failChoiceStore
	}
	out := []db.Choice{}
	for _, c := range s.choices {
		if c.TripID == tripID {
			out = append(out, c)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

func (s *fakeStore) GetChoice(_ context.Context, arg db.GetChoiceParams) (db.Choice, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failChoiceStore != nil {
		return db.Choice{}, s.failChoiceStore
	}
	for _, c := range s.choices {
		if c.ID == arg.ID && c.TripID == arg.TripID {
			return c, nil
		}
	}
	return db.Choice{}, pgx.ErrNoRows
}

func (s *fakeStore) InsertChoice(_ context.Context, tripID int64) (db.Choice, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, _, err := s.insertChoiceLocked(tripID)
	return row, err
}

func (s *fakeStore) insertChoiceLocked(tripID int64) (db.Choice, undo, error) {
	if s.failChoiceStore != nil {
		return db.Choice{}, nil, s.failChoiceStore
	}
	s.nextChoiceID++
	c := db.Choice{ID: s.nextChoiceID, TripID: tripID, Version: 1, CreatedAt: now(), UpdatedAt: now()}
	s.choices = append(s.choices, c)
	return c, func() { s.removeChoiceRowLocked(c.ID) }, nil
}

func (s *fakeStore) removeChoiceRowLocked(id int64) {
	for i, c := range s.choices {
		if c.ID == id {
			s.choices = append(s.choices[:i], s.choices[i+1:]...)
			return
		}
	}
}

func (s *fakeStore) BumpChoiceVersioned(_ context.Context, arg db.BumpChoiceVersionedParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.bumpChoiceLocked(arg.ID, arg.TripID, &arg.ExpectedVersion)
	return n, err
}

// bumpChoiceLocked bumps the choice's version; a non-nil expected version must match (0 rows otherwise).
func (s *fakeStore) bumpChoiceLocked(id, tripID int64, expected *int64) (int64, undo, error) {
	if s.failChoiceStore != nil {
		return 0, nil, s.failChoiceStore
	}
	for i, c := range s.choices {
		if c.ID != id || c.TripID != tripID || (expected != nil && c.Version != *expected) {
			continue
		}
		prev := c
		c.Version++
		c.UpdatedAt = now()
		s.choices[i] = c
		return 1, func() { s.restoreChoiceLocked(prev) }, nil
	}
	return 0, nil, nil
}

func (s *fakeStore) restoreChoiceLocked(prev db.Choice) {
	for i := range s.choices {
		if s.choices[i].ID == prev.ID {
			s.choices[i] = prev
		}
	}
}

func (s *fakeStore) DeleteChoice(_ context.Context, arg db.DeleteChoiceParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteChoiceLocked(arg)
	return n, err
}

// deleteChoiceLocked deletes the choice and, by the cascade, its option rows (the items and their marks stay).
func (s *fakeStore) deleteChoiceLocked(arg db.DeleteChoiceParams) (int64, undo, error) {
	if s.failChoiceStore != nil {
		return 0, nil, s.failChoiceStore
	}
	for _, c := range s.choices {
		if c.ID != arg.ID || c.TripID != arg.TripID {
			continue
		}
		var goneOpts []db.ChoiceOption
		kept := s.choiceOptions[:0:0]
		for _, o := range s.choiceOptions {
			if o.ChoiceID == c.ID && o.TripID == c.TripID {
				goneOpts = append(goneOpts, o)
			} else {
				kept = append(kept, o)
			}
		}
		s.choiceOptions = kept
		s.removeChoiceRowLocked(c.ID)
		return 1, func() {
			s.choices = append(s.choices, c)
			s.choiceOptions = append(s.choiceOptions, goneOpts...)
		}, nil
	}
	return 0, nil, nil
}

func (s *fakeStore) InsertChoiceOption(_ context.Context, arg db.InsertChoiceOptionParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.insertChoiceOptionLocked(arg)
	return err
}

func (s *fakeStore) insertChoiceOptionLocked(arg db.InsertChoiceOptionParams) (undo, error) {
	if s.failChoiceStore != nil {
		return nil, s.failChoiceStore
	}
	for _, o := range s.choiceOptions {
		if o.ItemID == arg.ItemID {
			return nil, errChoiceOptionExists
		}
	}
	o := db.ChoiceOption{ItemID: arg.ItemID, ChoiceID: arg.ChoiceID, TripID: arg.TripID}
	s.choiceOptions = append(s.choiceOptions, o)
	return func() { s.removeOptionRowLocked(o.ItemID) }, nil
}

func (s *fakeStore) removeOptionRowLocked(itemID int64) {
	for i, o := range s.choiceOptions {
		if o.ItemID == itemID {
			s.choiceOptions = append(s.choiceOptions[:i], s.choiceOptions[i+1:]...)
			return
		}
	}
}

func (s *fakeStore) DeleteChoiceOption(_ context.Context, arg db.DeleteChoiceOptionParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteChoiceOptionLocked(arg)
	return n, err
}

func (s *fakeStore) deleteChoiceOptionLocked(arg db.DeleteChoiceOptionParams) (int64, undo, error) {
	if s.failChoiceStore != nil {
		return 0, nil, s.failChoiceStore
	}
	for _, o := range s.choiceOptions {
		if o.ItemID == arg.ItemID && o.TripID == arg.TripID {
			s.removeOptionRowLocked(o.ItemID)
			return 1, func() { s.choiceOptions = append(s.choiceOptions, o) }, nil
		}
	}
	return 0, nil, nil
}

func (s *fakeStore) ListChoiceOptions(_ context.Context, tripID int64) ([]db.ListChoiceOptionsRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failChoiceStore != nil {
		return nil, s.failChoiceStore
	}
	out := []db.ListChoiceOptionsRow{}
	for _, o := range s.choiceOptions {
		if o.TripID == tripID {
			out = append(out, db.ListChoiceOptionsRow{ChoiceID: o.ChoiceID, ItemID: o.ItemID})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].ChoiceID != out[j].ChoiceID {
			return out[i].ChoiceID < out[j].ChoiceID
		}
		return out[i].ItemID < out[j].ItemID
	})
	return out, nil
}

func (s *fakeStore) ListChoiceItems(_ context.Context, arg db.ListChoiceItemsParams) ([]int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failChoiceStore != nil {
		return nil, s.failChoiceStore
	}
	out := []int64{}
	for _, o := range s.choiceOptions {
		if o.TripID == arg.TripID && o.ChoiceID == arg.ChoiceID {
			out = append(out, o.ItemID)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out, nil
}

func (s *fakeStore) GetChoiceOfItem(_ context.Context, arg db.GetChoiceOfItemParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failChoiceStore != nil {
		return 0, s.failChoiceStore
	}
	for _, o := range s.choiceOptions {
		if o.TripID == arg.TripID && o.ItemID == arg.ItemID {
			return o.ChoiceID, nil
		}
	}
	return 0, pgx.ErrNoRows
}

// ---- marks ---------------------------------------------------------------------------------------------------------------

func sameTarget(m db.Mark, itemID, ideaID pgtype.Int8) bool {
	return m.ItemID == itemID && m.IdeaID == ideaID
}

func (s *fakeStore) InsertMark(_ context.Context, arg db.InsertMarkParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.insertMarkLocked(arg)
	return n, err
}

// insertMarkLocked mirrors ON CONFLICT DO NOTHING: a second mark of the same email on the same target changes nothing.
func (s *fakeStore) insertMarkLocked(arg db.InsertMarkParams) (int64, undo, error) {
	if s.failChoiceStore != nil {
		return 0, nil, s.failChoiceStore
	}
	for _, m := range s.marks {
		if m.Email == arg.Email && sameTarget(m, arg.ItemID, arg.IdeaID) {
			return 0, nil, nil
		}
	}
	s.nextMarkID++
	m := db.Mark{ID: s.nextMarkID, TripID: arg.TripID, Email: arg.Email, ItemID: arg.ItemID, IdeaID: arg.IdeaID, CreatedAt: now()}
	s.marks = append(s.marks, m)
	return 1, func() { s.removeMarksLocked(func(x db.Mark) bool { return x.ID == m.ID }) }, nil
}

// removeMarksLocked deletes every mark matching drop and returns the deleted rows.
func (s *fakeStore) removeMarksLocked(drop func(db.Mark) bool) []db.Mark {
	var gone []db.Mark
	kept := s.marks[:0:0]
	for _, m := range s.marks {
		if drop(m) {
			gone = append(gone, m)
		} else {
			kept = append(kept, m)
		}
	}
	s.marks = kept
	return gone
}

// deleteMarksLocked is the shared body of every mark delete: it returns the count and the undo that restores the rows.
func (s *fakeStore) deleteMarksLocked(drop func(db.Mark) bool) (int64, undo, error) {
	if s.failChoiceStore != nil {
		return 0, nil, s.failChoiceStore
	}
	gone := s.removeMarksLocked(drop)
	return int64(len(gone)), func() { s.marks = append(s.marks, gone...) }, nil
}

func (s *fakeStore) DeleteMark(_ context.Context, arg db.DeleteMarkParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteMarkLocked(arg)
	return n, err
}

func (s *fakeStore) deleteMarkLocked(arg db.DeleteMarkParams) (int64, undo, error) {
	return s.deleteMarksLocked(func(m db.Mark) bool {
		return m.TripID == arg.TripID && m.Email == arg.Email && sameTarget(m, arg.ItemID, arg.IdeaID)
	})
}

func (s *fakeStore) DeleteItemMarks(_ context.Context, arg db.DeleteItemMarksParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteItemMarksLocked(arg)
	return n, err
}

func (s *fakeStore) deleteItemMarksLocked(arg db.DeleteItemMarksParams) (int64, undo, error) {
	return s.deleteMarksLocked(func(m db.Mark) bool {
		return m.TripID == arg.TripID && m.ItemID.Valid && arg.ItemID.Valid && m.ItemID.Int64 == arg.ItemID.Int64
	})
}

func (s *fakeStore) DeleteMemberMarks(_ context.Context, arg db.DeleteMemberMarksParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteMemberMarksLocked(arg)
	return n, err
}

func (s *fakeStore) deleteMemberMarksLocked(arg db.DeleteMemberMarksParams) (int64, undo, error) {
	email := strings.ToLower(arg.Email)
	return s.deleteMarksLocked(func(m db.Mark) bool { return m.TripID == arg.TripID && m.Email == email })
}

// isTripMemberLocked mirrors the JOIN on trip_members every mark listing and count makes.
func (s *fakeStore) isTripMemberLocked(tripID int64, email string) bool {
	for _, m := range s.tripMembers {
		if m.TripID == tripID && m.Email == email {
			return true
		}
	}
	return false
}

// memberMarksLocked returns the trip's marks of current members matching keep, ordered by created_at, id.
func (s *fakeStore) memberMarksLocked(tripID int64, keep func(db.Mark) bool) []db.Mark {
	out := []db.Mark{}
	for _, m := range s.marks {
		if m.TripID == tripID && s.isTripMemberLocked(tripID, m.Email) && keep(m) {
			out = append(out, m)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if !a.CreatedAt.Time.Equal(b.CreatedAt.Time) {
			return a.CreatedAt.Time.Before(b.CreatedAt.Time)
		}
		return a.ID < b.ID
	})
	return out
}

func (s *fakeStore) ListMarks(_ context.Context, tripID int64) ([]db.ListMarksRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failChoiceStore != nil {
		return nil, s.failChoiceStore
	}
	out := []db.ListMarksRow{}
	for _, m := range s.memberMarksLocked(tripID, func(db.Mark) bool { return true }) {
		out = append(out, db.ListMarksRow{ID: m.ID, Email: m.Email, ItemID: m.ItemID, IdeaID: m.IdeaID,
			Name: s.personSettings[m.Email].DisplayName, CreatedAt: m.CreatedAt})
	}
	return out, nil
}

func (s *fakeStore) ListTargetMarks(_ context.Context, arg db.ListTargetMarksParams) ([]db.ListTargetMarksRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failChoiceStore != nil {
		return nil, s.failChoiceStore
	}
	out := []db.ListTargetMarksRow{}
	for _, m := range s.memberMarksLocked(arg.TripID, func(m db.Mark) bool { return sameTarget(m, arg.ItemID, arg.IdeaID) }) {
		out = append(out, db.ListTargetMarksRow{ID: m.ID, Email: m.Email, ItemID: m.ItemID, IdeaID: m.IdeaID,
			Name: s.personSettings[m.Email].DisplayName, CreatedAt: m.CreatedAt})
	}
	return out, nil
}

func (s *fakeStore) CountIdeaMarks(_ context.Context, arg db.CountIdeaMarksParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failChoiceStore != nil {
		return 0, s.failChoiceStore
	}
	rows := s.memberMarksLocked(arg.TripID, func(m db.Mark) bool {
		return m.IdeaID.Valid && arg.IdeaID.Valid && m.IdeaID.Int64 == arg.IdeaID.Int64
	})
	return int64(len(rows)), nil
}

// ---- cascades of other tables' deletes ----------------------------------------------------------------------------------

// cascadeItemDeleteLocked removes the item's option row and marks, as the composite ON DELETE CASCADE FKs do.
func (s *fakeStore) cascadeItemDeleteLocked(tripID, itemID int64) undo {
	var goneOpts []db.ChoiceOption
	for _, o := range s.choiceOptions {
		if o.ItemID == itemID && o.TripID == tripID {
			goneOpts = append(goneOpts, o)
		}
	}
	for _, o := range goneOpts {
		s.removeOptionRowLocked(o.ItemID)
	}
	goneMarks := s.removeMarksLocked(func(m db.Mark) bool {
		return m.TripID == tripID && m.ItemID.Valid && m.ItemID.Int64 == itemID
	})
	return func() {
		s.choiceOptions = append(s.choiceOptions, goneOpts...)
		s.marks = append(s.marks, goneMarks...)
	}
}

// cascadeIdeaDeleteLocked removes the idea's marks, as the composite ON DELETE CASCADE FK does.
func (s *fakeStore) cascadeIdeaDeleteLocked(tripID, ideaID int64) undo {
	goneMarks := s.removeMarksLocked(func(m db.Mark) bool {
		return m.TripID == tripID && m.IdeaID.Valid && m.IdeaID.Int64 == ideaID
	})
	return func() { s.marks = append(s.marks, goneMarks...) }
}

// cascadeTripDeleteLocked removes the trip's choices, options and marks, as the trip FKs do.
func (s *fakeStore) cascadeTripDeleteLocked(tripID int64) undo {
	var goneChoices []db.Choice
	keptChoices := s.choices[:0:0]
	for _, c := range s.choices {
		if c.TripID == tripID {
			goneChoices = append(goneChoices, c)
		} else {
			keptChoices = append(keptChoices, c)
		}
	}
	s.choices = keptChoices
	var goneOpts []db.ChoiceOption
	keptOpts := s.choiceOptions[:0:0]
	for _, o := range s.choiceOptions {
		if o.TripID == tripID {
			goneOpts = append(goneOpts, o)
		} else {
			keptOpts = append(keptOpts, o)
		}
	}
	s.choiceOptions = keptOpts
	goneMarks := s.removeMarksLocked(func(m db.Mark) bool { return m.TripID == tripID })
	return func() {
		s.choices = append(s.choices, goneChoices...)
		s.choiceOptions = append(s.choiceOptions, goneOpts...)
		s.marks = append(s.marks, goneMarks...)
	}
}

// ---- test accessors and seeds ---------------------------------------------------------------------------------------------

// choiceRows returns a copy of the stored choices, ordered by id.
func (s *fakeStore) choiceRows() []db.Choice {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]db.Choice{}, s.choices...)
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// optionRows returns a copy of the stored choice_options rows, ordered by item id.
func (s *fakeStore) optionRows() []db.ChoiceOption {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]db.ChoiceOption{}, s.choiceOptions...)
	sort.Slice(out, func(i, j int) bool { return out[i].ItemID < out[j].ItemID })
	return out
}

// markRows returns a copy of the stored marks (members or not), ordered by id.
func (s *fakeStore) markRows() []db.Mark {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]db.Mark{}, s.marks...)
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// seedChoice stores a choice with the given option items and returns its id. A zero Version becomes 1.
func (s *fakeStore) seedChoice(c db.Choice, itemIDs ...int64) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if c.ID == 0 {
		s.nextChoiceID++
		c.ID = s.nextChoiceID
	} else if c.ID > s.nextChoiceID {
		s.nextChoiceID = c.ID
	}
	if c.Version == 0 {
		c.Version = 1
	}
	s.choices = append(s.choices, c)
	for _, id := range itemIDs {
		s.choiceOptions = append(s.choiceOptions, db.ChoiceOption{ItemID: id, ChoiceID: c.ID, TripID: c.TripID})
	}
	return c.ID
}

// seedMark stores a mark as given and returns its id. A zero ID gets the next one; a zero CreatedAt becomes now.
func (s *fakeStore) seedMark(m db.Mark) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if m.ID == 0 {
		s.nextMarkID++
		m.ID = s.nextMarkID
	} else if m.ID > s.nextMarkID {
		s.nextMarkID = m.ID
	}
	if !m.CreatedAt.Valid {
		m.CreatedAt = now()
	}
	s.marks = append(s.marks, m)
	return m.ID
}

// ---- transaction view: every write records its undo ---------------------------------------------------------------------

func (t *txStore) InsertChoice(_ context.Context, tripID int64) (db.Choice, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	row, u, err := t.insertChoiceLocked(tripID)
	t.record(u)
	return row, err
}

func (t *txStore) BumpChoiceVersioned(_ context.Context, arg db.BumpChoiceVersionedParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.bumpChoiceLocked(arg.ID, arg.TripID, &arg.ExpectedVersion)
	t.record(u)
	return n, err
}

func (t *txStore) DeleteChoice(_ context.Context, arg db.DeleteChoiceParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteChoiceLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) InsertChoiceOption(_ context.Context, arg db.InsertChoiceOptionParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.insertChoiceOptionLocked(arg)
	t.record(u)
	return err
}

func (t *txStore) DeleteChoiceOption(_ context.Context, arg db.DeleteChoiceOptionParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteChoiceOptionLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) InsertMark(_ context.Context, arg db.InsertMarkParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.insertMarkLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) DeleteMark(_ context.Context, arg db.DeleteMarkParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteMarkLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) DeleteItemMarks(_ context.Context, arg db.DeleteItemMarksParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteItemMarksLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) DeleteMemberMarks(_ context.Context, arg db.DeleteMemberMarksParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteMemberMarksLocked(arg)
	t.record(u)
	return n, err
}
