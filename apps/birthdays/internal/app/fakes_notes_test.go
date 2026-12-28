package app

import (
	"cmp"
	"context"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// The date_notes queries of fakeStore: one note per (birthday, author), mirroring sql/queries.sql.

type fNote struct {
	BirthdayID, AuthorID int64
	Text                 string
	Shared               bool
	UpdatedAt            time.Time
}

func (s *fakeStore) UpsertViewerNote(_ context.Context, a db.UpsertViewerNoteParams) (db.UpsertViewerNoteRow, error) {
	b, ok := s.birthdayByID(a.BirthdayID)
	if !ok || !s.canSee(b, a.ViewerID, a.ViewerEmail) {
		return db.UpsertViewerNoteRow{}, pgx.ErrNoRows
	}
	now := time.Now().UTC()
	for i, n := range s.notes {
		if n.BirthdayID == b.ID && n.AuthorID == a.ViewerID {
			s.notes[i].Text = a.Text
			if a.Shared.Valid {
				s.notes[i].Shared = a.Shared.Bool
			}
			s.notes[i].UpdatedAt = now
			return db.UpsertViewerNoteRow{Text: a.Text, Shared: s.notes[i].Shared, UpdatedAt: pgtype.Timestamptz{Time: now, Valid: true}}, nil
		}
	}
	shared := a.Shared.Valid && a.Shared.Bool
	s.notes = append(s.notes, fNote{BirthdayID: b.ID, AuthorID: a.ViewerID, Text: a.Text, Shared: shared, UpdatedAt: now})
	return db.UpsertViewerNoteRow{Text: a.Text, Shared: shared, UpdatedAt: pgtype.Timestamptz{Time: now, Valid: true}}, nil
}

func (s *fakeStore) ListViewerNotes(_ context.Context, a db.ListViewerNotesParams) ([]db.ListViewerNotesRow, error) {
	b, ok := s.birthdayByID(a.BirthdayID)
	if !ok || !s.canSee(b, a.ViewerID, a.ViewerEmail) {
		return nil, nil
	}
	var out []db.ListViewerNotesRow
	for _, n := range s.notes {
		if n.BirthdayID != b.ID || (n.AuthorID != a.ViewerID && !n.Shared) {
			continue
		}
		author, _ := s.userByID(n.AuthorID)
		out = append(out, db.ListViewerNotesRow{Text: n.Text, Shared: n.Shared, AuthorEmail: author.Email,
			Mine: n.AuthorID == a.ViewerID, UpdatedAt: pgtype.Timestamptz{Time: n.UpdatedAt, Valid: true}})
	}
	if s.existingNotesOrder != nil {
		slices.SortStableFunc(out, func(x, y db.ListViewerNotesRow) int {
			return cmp.Compare(s.noteRank(x.AuthorEmail), s.noteRank(y.AuthorEmail))
		})
		return out, nil
	}
	slices.SortStableFunc(out, func(x, y db.ListViewerNotesRow) int {
		if x.Mine != y.Mine {
			if x.Mine {
				return -1
			}
			return 1
		}
		return cmp.Compare(x.AuthorEmail, y.AuthorEmail)
	})
	return out, nil
}

// noteRank is an author's index in existingNotesOrder; unlisted authors rank after every listed one.
func (s *fakeStore) noteRank(email string) int {
	if i := slices.Index(s.existingNotesOrder, email); i >= 0 {
		return i
	}
	return len(s.existingNotesOrder)
}

func (s *fakeStore) DeleteOwnNote(_ context.Context, a db.DeleteOwnNoteParams) error {
	s.notes = slices.DeleteFunc(s.notes, func(x fNote) bool { return x.BirthdayID == a.BirthdayID && x.AuthorID == a.ViewerID })
	return nil
}

func (s *fakeStore) DeleteSharedPersonNotes(_ context.Context, a db.DeleteSharedPersonNotesParams) error {
	if s.failSharedNotes != nil {
		return s.failSharedNotes
	}
	b, ok := s.birthdayByID(a.BirthdayID)
	u := s.users[a.Email]
	if ok && b.OwnerID == a.OwnerID {
		s.notes = slices.DeleteFunc(s.notes, func(x fNote) bool { return x.BirthdayID == b.ID && x.AuthorID == u.ID })
	}
	return nil
}

func (s *fakeStore) DeleteOwnNotes(_ context.Context, a db.DeleteOwnNotesParams) error {
	if s.failSharedNotes != nil {
		return s.failSharedNotes
	}
	s.notes = slices.DeleteFunc(s.notes, func(x fNote) bool { return x.BirthdayID == a.BirthdayID && x.AuthorID == a.ViewerID })
	return nil
}
