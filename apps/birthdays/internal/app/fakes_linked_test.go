package app

import (
	"cmp"
	"context"
	"slices"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// The link-group read queries of fakeStore (ListLinkedNotes, ListLinkedGifts, ListLinkedWith), mirroring
// sql/queries.sql: owner-gated, the group read from the viewer's own copy, a LinkGroupID of 0 never matching.

// linkedGroup is the viewer's copy's group, or 0 when the viewer does not own the date or it is ungrouped.
func (s *fakeStore) linkedGroup(viewerID, birthdayID int64) int64 {
	b, ok := s.birthdayByID(birthdayID)
	if !ok || b.OwnerID != viewerID {
		return 0
	}
	return b.LinkGroupID
}

// cutEitherWay reports a cut in either direction between a and b in the group.
func (s *fakeStore) cutEitherWay(group, a, b int64) bool {
	for _, c := range s.linkCuts {
		if c.GroupID == group && ((c.CutterID == a && c.TargetID == b) || (c.CutterID == b && c.TargetID == a)) {
			return true
		}
	}
	return false
}

func (s *fakeStore) failLinked(name string) bool { return s.failLinkedQuery == name }

func (s *fakeStore) ListLinkedNotes(_ context.Context, a db.ListLinkedNotesParams) ([]db.ListLinkedNotesRow, error) {
	if s.failLinked("ListLinkedNotes") {
		return nil, errBoom
	}
	g := s.linkedGroup(a.ViewerID, a.BirthdayID)
	if g == 0 {
		return nil, nil
	}
	newest := map[int64]fNote{} // by author
	for _, n := range s.notes {
		nb, ok := s.birthdayByID(n.BirthdayID)
		if !ok || nb.LinkGroupID != g || n.AuthorID != nb.OwnerID || n.AuthorID == a.ViewerID || !n.Shared ||
			s.cutEitherWay(g, a.ViewerID, n.AuthorID) {
			continue
		}
		cur, seen := newest[n.AuthorID]
		if !seen || n.UpdatedAt.After(cur.UpdatedAt) || (n.UpdatedAt.Equal(cur.UpdatedAt) && n.BirthdayID > cur.BirthdayID) {
			newest[n.AuthorID] = n
		}
	}
	var out []db.ListLinkedNotesRow
	for _, n := range newest {
		author, _ := s.userByID(n.AuthorID)
		out = append(out, db.ListLinkedNotesRow{Text: n.Text, AuthorEmail: author.Email, UpdatedAt: pgtype.Timestamptz{Time: n.UpdatedAt, Valid: true}})
	}
	// The SQL orders by author id (DISTINCT ON); the handler owns the email ordering.
	slices.SortFunc(out, func(x, y db.ListLinkedNotesRow) int {
		return cmp.Compare(s.users[x.AuthorEmail].ID, s.users[y.AuthorEmail].ID)
	})
	return out, nil
}

func (s *fakeStore) ListLinkedGifts(_ context.Context, a db.ListLinkedGiftsParams) ([]db.ListLinkedGiftsRow, error) {
	if s.failLinked("ListLinkedGifts") {
		return nil, errBoom
	}
	g := s.linkedGroup(a.ViewerID, a.BirthdayID)
	if g == 0 {
		return nil, nil
	}
	var out []db.ListLinkedGiftsRow
	for _, gi := range s.gifts {
		nb, ok := s.birthdayByID(gi.BirthdayID)
		if !ok || nb.LinkGroupID != g || gi.AuthorID != nb.OwnerID || gi.AuthorID == a.ViewerID || !gi.Shared ||
			s.cutEitherWay(g, a.ViewerID, gi.AuthorID) {
			continue
		}
		author, _ := s.userByID(gi.AuthorID)
		out = append(out, db.ListLinkedGiftsRow{ID: gi.ID, Text: gi.Text, AuthorEmail: author.Email})
	}
	slices.SortFunc(out, func(x, y db.ListLinkedGiftsRow) int { return cmp.Compare(x.ID, y.ID) })
	return out, nil
}

func (s *fakeStore) ListLinkedWith(_ context.Context, a db.ListLinkedWithParams) ([]db.ListLinkedWithRow, error) {
	if s.failLinked("ListLinkedWith") {
		return nil, errBoom
	}
	g := s.linkedGroup(a.ViewerID, a.BirthdayID)
	if g == 0 {
		return nil, nil
	}
	seen := map[int64]bool{}
	var out []db.ListLinkedWithRow
	for _, b := range s.birthdays {
		if b.LinkGroupID != g || b.OwnerID == a.ViewerID || seen[b.OwnerID] {
			continue
		}
		seen[b.OwnerID] = true
		u, _ := s.userByID(b.OwnerID)
		iCut := slices.Contains(s.linkCuts, fLinkCut{GroupID: g, CutterID: a.ViewerID, TargetID: b.OwnerID})
		out = append(out, db.ListLinkedWithRow{Email: u.Email, ICut: iCut, Sharing: !s.cutEitherWay(g, a.ViewerID, b.OwnerID)})
	}
	slices.SortFunc(out, func(x, y db.ListLinkedWithRow) int { return cmp.Compare(x.Email, y.Email) })
	return out, nil
}
