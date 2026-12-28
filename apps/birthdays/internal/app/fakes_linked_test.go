package app

import (
	"cmp"
	"context"
	"slices"
	"strconv"

	"github.com/jackc/pgx/v5"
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

// The write queries of fakeStore. When failLinkedQuery names one, it applies its mutation and then returns errBoom
// (post-write), so the failure tests prove the transaction rollback restores the state.

func (s *fakeStore) LockOwnedBirthdayGroup(_ context.Context, a db.LockOwnedBirthdayGroupParams) (db.LockOwnedBirthdayGroupRow, error) {
	b, ok := s.birthdayByID(a.BirthdayID)
	if !ok || b.OwnerID != a.OwnerID {
		return db.LockOwnedBirthdayGroupRow{}, pgx.ErrNoRows
	}
	s.logLock("lock-owned:" + strconv.FormatInt(b.ID, 10))
	return db.LockOwnedBirthdayGroupRow{ID: b.ID, LinkGroupID: pgtype.Int8{Int64: b.LinkGroupID, Valid: b.LinkGroupID != 0}}, nil
}

func (s *fakeStore) GetOwnedBirthdayLinkGroup(_ context.Context, a db.GetOwnedBirthdayLinkGroupParams) (pgtype.Int8, error) {
	b, ok := s.birthdayByID(a.BirthdayID)
	if !ok || b.OwnerID != a.OwnerID {
		return pgtype.Int8{}, pgx.ErrNoRows
	}
	return pgtype.Int8{Int64: b.LinkGroupID, Valid: b.LinkGroupID != 0}, nil
}

func (s *fakeStore) ClearBirthdayLinkGroup(_ context.Context, a db.ClearBirthdayLinkGroupParams) (int64, error) {
	var n int64
	for i, b := range s.birthdays {
		if b.ID == a.BirthdayID && b.OwnerID == a.OwnerID && b.LinkGroupID != 0 {
			s.birthdays[i].LinkGroupID = 0
			n++
		}
	}
	if s.failLinked("ClearBirthdayLinkGroup") {
		return n, errBoom
	}
	if s.failLinked("ClearBirthdayLinkGroupShort") && n > 0 { // reports one row fewer than it cleared
		n--
	}
	return n, nil
}

func (s *fakeStore) InsertLinkCut(_ context.Context, a db.InsertLinkCutParams) error {
	c := fLinkCut{GroupID: a.GroupID, CutterID: a.CutterID, TargetID: a.TargetID}
	if !slices.Contains(s.linkCuts, c) {
		s.linkCuts = append(s.linkCuts, c)
	}
	if s.failLinked("InsertLinkCut") {
		return errBoom
	}
	return nil
}

func (s *fakeStore) DeleteLinkCut(_ context.Context, a db.DeleteLinkCutParams) (int64, error) {
	c := fLinkCut{GroupID: a.GroupID, CutterID: a.CutterID, TargetID: a.TargetID}
	var n int64
	if slices.Contains(s.linkCuts, c) {
		s.linkCuts = slices.DeleteFunc(s.linkCuts, func(x fLinkCut) bool { return x == c })
		n = 1
	}
	if s.failLinked("DeleteLinkCut") {
		return n, errBoom
	}
	return n, nil
}

func (s *fakeStore) DeleteUserGroupCuts(_ context.Context, a db.DeleteUserGroupCutsParams) (int64, error) {
	before := len(s.linkCuts)
	s.linkCuts = slices.DeleteFunc(s.linkCuts, func(x fLinkCut) bool {
		return x.GroupID == a.GroupID && (x.CutterID == a.UserID || x.TargetID == a.UserID)
	})
	n := int64(before - len(s.linkCuts))
	if s.failLinked("DeleteUserGroupCuts") {
		return n, errBoom
	}
	return n, nil
}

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
