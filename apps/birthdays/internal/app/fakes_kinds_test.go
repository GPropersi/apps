package app

import (
	"context"
	"errors"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// The kinds queries of fakeStore, mirroring sql/queries.sql. UserID 0 is a built-in (user_id NULL).

type fKind struct {
	ID, UserID int64
	Name       string
	Tint       int16
	GiftIdeas  bool
	Notes      bool
}

// fKindSetting is one kind_settings row; a nil toggle is NULL (inherit the kinds row).
type fKindSetting struct {
	UserID, KindID int64
	GiftIdeas      *bool
	Notes          *bool
}

// effectiveToggles mirrors COALESCE(ks.x, k.x) with ks joined on (user, kind).
func (s *fakeStore) effectiveToggles(k fKind, userID int64) (giftIdeas, notes bool) {
	giftIdeas, notes = k.GiftIdeas, k.Notes
	for _, ks := range s.kindSettings {
		if ks.UserID == userID && ks.KindID == k.ID {
			if ks.GiftIdeas != nil {
				giftIdeas = *ks.GiftIdeas
			}
			if ks.Notes != nil {
				notes = *ks.Notes
			}
		}
	}
	return giftIdeas, notes
}

func pgBoolToPtr(b pgtype.Bool) *bool {
	if !b.Valid {
		return nil
	}
	v := b.Bool
	return &v
}

// UpsertKindSettings mirrors the SQL: a null toggle keeps the stored column. The CHECK allows only kinds 1 and 2.
func (s *fakeStore) UpsertKindSettings(_ context.Context, a db.UpsertKindSettingsParams) error {
	if a.KindID != kindBirthdayID && a.KindID != kindAnniversaryID {
		return errFKViolation
	}
	for i, ks := range s.kindSettings {
		if ks.UserID == a.UserID && ks.KindID == a.KindID {
			if a.GiftIdeas.Valid {
				s.kindSettings[i].GiftIdeas = pgBoolToPtr(a.GiftIdeas)
			}
			if a.Notes.Valid {
				s.kindSettings[i].Notes = pgBoolToPtr(a.Notes)
			}
			return nil
		}
	}
	s.kindSettings = append(s.kindSettings, fKindSetting{UserID: a.UserID, KindID: a.KindID,
		GiftIdeas: pgBoolToPtr(a.GiftIdeas), Notes: pgBoolToPtr(a.Notes)})
	return nil
}

var errFKViolation = errors.New("foreign key violation")

// seededKinds is the migration's three built-ins.
func seededKinds() []fKind {
	return []fKind{
		{ID: 1, Name: "Birthday", Tint: 0, GiftIdeas: true, Notes: true},
		{ID: 2, Name: "Anniversary", Tint: 1, GiftIdeas: true, Notes: true},
		{ID: 3, Name: "Other kinds", Tint: 2, GiftIdeas: true, Notes: true},
	}
}

// kindOf is a date's kind id; 0 (unset in a seeded row) reads as Birthday, like the column default.
func kindOf(b fBirthday) int64 {
	if b.KindID == 0 {
		return kindBirthdayID
	}
	return b.KindID
}

func (s *fakeStore) dateCount(ownerID, kindID int64) int64 {
	var n int64
	for _, b := range s.birthdays {
		if b.OwnerID == ownerID && kindOf(b) == kindID {
			n++
		}
	}
	return n
}

// kindVisible is the owner scope of GetKind: every built-in plus the caller's own customs.
func kindVisible(k fKind, userID int64) bool { return k.UserID == 0 || k.UserID == userID }

// nameClash mirrors the NOT EXISTS pre-check: any built-in name or one of the caller's customs, case-insensitive,
// excluding the row being updated (exceptID 0 for an insert).
func (s *fakeStore) nameClash(userID int64, name string, exceptID int64) bool {
	for _, k := range s.kinds {
		if k.ID != exceptID && kindVisible(k, userID) && strings.EqualFold(k.Name, name) {
			return true
		}
	}
	return false
}

func (s *fakeStore) ListKinds(_ context.Context, userID int64) ([]db.ListKindsRow, error) {
	if s.failListKinds != nil {
		return nil, s.failListKinds
	}
	var vis []fKind
	for _, k := range s.kinds {
		if (k.UserID == 0 && k.ID != kindOtherID) || k.UserID == userID {
			vis = append(vis, k)
		}
	}
	slices.SortFunc(vis, func(a, b fKind) int {
		if (a.UserID == 0) != (b.UserID == 0) {
			if a.UserID == 0 {
				return -1
			}
			return 1
		}
		if a.UserID == 0 {
			return int(a.ID - b.ID)
		}
		if c := strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)); c != 0 {
			return c
		}
		return int(a.ID - b.ID)
	})
	out := make([]db.ListKindsRow, 0, len(vis))
	for _, k := range vis {
		gift, notes := s.effectiveToggles(k, userID)
		out = append(out, db.ListKindsRow{ID: k.ID, Name: k.Name, BuiltIn: k.UserID == 0, Tint: k.Tint,
			GiftIdeas: gift, Notes: notes, DateCount: s.dateCount(userID, k.ID)})
	}
	return out, nil
}

func (s *fakeStore) GetKind(_ context.Context, a db.GetKindParams) (db.GetKindRow, error) {
	for _, k := range s.kinds {
		if k.ID == a.KindID && kindVisible(k, a.UserID) {
			gift, notes := s.effectiveToggles(k, a.UserID)
			return db.GetKindRow{ID: k.ID, Name: k.Name, BuiltIn: k.UserID == 0, Tint: k.Tint, GiftIdeas: gift,
				Notes: notes, DateCount: s.dateCount(a.UserID, k.ID)}, nil
		}
	}
	return db.GetKindRow{}, pgx.ErrNoRows
}

func (s *fakeStore) CountCustomKinds(_ context.Context, userID int64) (int64, error) {
	var n int64
	for _, k := range s.kinds {
		if k.UserID == userID {
			n++
		}
	}
	return n, nil
}

func (s *fakeStore) InsertKind(_ context.Context, a db.InsertKindParams) (db.InsertKindRow, error) {
	if s.failInsertKind != nil {
		return db.InsertKindRow{}, s.failInsertKind
	}
	if s.nameClash(a.UserID, a.Name, 0) {
		return db.InsertKindRow{}, pgx.ErrNoRows
	}
	s.nextKindID++
	k := fKind{ID: s.nextKindID, UserID: a.UserID, Name: a.Name, Tint: a.Tint, GiftIdeas: a.GiftIdeas.Valid && a.GiftIdeas.Bool, Notes: !a.Notes.Valid || a.Notes.Bool}
	s.kinds = append(s.kinds, k)
	return db.InsertKindRow{ID: k.ID, Name: k.Name, Tint: k.Tint, GiftIdeas: k.GiftIdeas, Notes: k.Notes}, nil
}

func (s *fakeStore) UpdateOwnedKind(_ context.Context, a db.UpdateOwnedKindParams) (db.UpdateOwnedKindRow, error) {
	if s.failUpdateKind != nil {
		return db.UpdateOwnedKindRow{}, s.failUpdateKind
	}
	for i, k := range s.kinds {
		if k.ID != a.KindID || k.UserID != a.UserID || k.UserID == 0 {
			continue
		}
		if a.Name.Valid && s.nameClash(a.UserID, a.Name.String, k.ID) {
			return db.UpdateOwnedKindRow{}, pgx.ErrNoRows
		}
		if a.Name.Valid {
			s.kinds[i].Name = a.Name.String
		}
		if a.Tint.Valid {
			s.kinds[i].Tint = a.Tint.Int16
		}
		if a.GiftIdeas.Valid {
			s.kinds[i].GiftIdeas = a.GiftIdeas.Bool
		}
		if a.Notes.Valid {
			s.kinds[i].Notes = a.Notes.Bool
		}
		k = s.kinds[i]
		return db.UpdateOwnedKindRow{ID: k.ID, Name: k.Name, Tint: k.Tint, GiftIdeas: k.GiftIdeas, Notes: k.Notes}, nil
	}
	return db.UpdateOwnedKindRow{}, pgx.ErrNoRows
}

// DeleteOwnedKind mirrors the NO ACTION foreign key: a kind a date still uses cannot be deleted.
func (s *fakeStore) DeleteOwnedKind(_ context.Context, a db.DeleteOwnedKindParams) (int64, error) {
	for _, k := range s.kinds {
		if k.ID != a.KindID || k.UserID != a.UserID || k.UserID == 0 {
			continue
		}
		for _, b := range s.birthdays {
			if kindOf(b) == k.ID {
				return 0, errFKViolation
			}
		}
		if s.kindReferenced(k.ID) { // kind_overrides and kind_routes reference kinds with NO ACTION too
			return 0, errFKViolation
		}
		s.kinds = slices.DeleteFunc(s.kinds, func(x fKind) bool { return x.ID == k.ID })
		return 1, nil
	}
	return 0, nil
}

func (s *fakeStore) ReassignKindDates(_ context.Context, a db.ReassignKindDatesParams) (int64, error) {
	var n int64
	for i, b := range s.birthdays {
		if b.OwnerID == a.OwnerID && kindOf(b) == a.OldKindID {
			s.birthdays[i].KindID = a.TargetKindID
			n++
		}
	}
	if s.failReassignKind != nil { // the dates have moved, then the step fails: the transaction must roll them back
		return 0, s.failReassignKind
	}
	return n, nil
}

func (s *fakeStore) ListViewerAccessForIds(_ context.Context, a db.ListViewerAccessForIdsParams) ([]db.ListViewerAccessForIdsRow, error) {
	if !s.inTx { // a plain read races with another request's InTx state swap otherwise (the concurrent send tests)
		s.mu.Lock()
		defer s.mu.Unlock()
	}
	var out []db.ListViewerAccessForIdsRow
	for _, b := range s.birthdays {
		if slices.Contains(a.Ids, b.ID) && s.canSee(b, a.ViewerID, a.ViewerEmail) {
			out = append(out, db.ListViewerAccessForIdsRow{ID: b.ID, IsMine: b.OwnerID == a.ViewerID})
		}
	}
	slices.SortFunc(out, func(x, y db.ListViewerAccessForIdsRow) int { return int(x.ID - y.ID) })
	return out, nil
}

// SetOwnedBirthdaysKind counts matched rows (including one already at the target kind), like the SQL's affected count.
func (s *fakeStore) SetOwnedBirthdaysKind(_ context.Context, a db.SetOwnedBirthdaysKindParams) (int64, error) {
	var n int64
	for i, b := range s.birthdays {
		if b.OwnerID == a.OwnerID && slices.Contains(a.Ids, b.ID) {
			s.birthdays[i].KindID = a.TargetKindID
			n++
		}
	}
	if s.failSetKind != nil { // the dates have moved, then the step fails: the transaction must roll them back
		return 0, s.failSetKind
	}
	if s.failSetKindShort && n > 0 { // a date deleted between classify and update: one row fewer matched
		n--
	}
	return n, nil
}

func (s *fakeStore) CountKindDates(_ context.Context, a db.CountKindDatesParams) (int64, error) {
	return s.dateCount(a.OwnerID, a.KindID), nil
}
