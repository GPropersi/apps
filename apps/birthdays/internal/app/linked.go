package app

import (
	"cmp"
	"context"
	"slices"
	"strings"
	"time"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// Link-group visibility on the date detail: the other members' shared notes and gift ideas, and who else holds a
// linked copy. The queries are owner-gated, so a live-share viewer or an ungrouped date yields nothing.

// linkedWithJSON is one other member of the viewer's copy's link group.
type linkedWithJSON struct {
	Email   string `json:"email"`
	ICut    bool   `json:"i_cut"`
	Sharing bool   `json:"sharing"`
}

func (s *Server) linkedWithFor(ctx context.Context, v viewer, birthdayID int64) ([]linkedWithJSON, error) {
	rows, err := s.Store.ListLinkedWith(ctx, db.ListLinkedWithParams{ViewerID: v.user.ID, BirthdayID: birthdayID})
	if err != nil {
		return nil, err
	}
	out := make([]linkedWithJSON, 0, len(rows))
	for _, r := range rows {
		out = append(out, linkedWithJSON{Email: r.Email, ICut: r.ICut, Sharing: r.Sharing})
	}
	return out, nil
}

// mergeLinkedGifts appends the linked gifts to the existing ones and orders the combined list by id.
func (s *Server) mergeLinkedGifts(ctx context.Context, v viewer, birthdayID int64, gifts []giftJSON) ([]giftJSON, error) {
	rows, err := s.Store.ListLinkedGifts(ctx, db.ListLinkedGiftsParams{ViewerID: v.user.ID, BirthdayID: birthdayID})
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return gifts, nil
	}
	for _, g := range rows {
		gifts = append(gifts, giftJSON{ID: g.ID, Text: g.Text, Shared: true, AuthorEmail: g.AuthorEmail, Mine: false})
	}
	slices.SortFunc(gifts, func(a, b giftJSON) int { return cmp.Compare(a.ID, b.ID) })
	return gifts, nil
}

// mergeLinkedNotes adds the linked notes of authors not already present. With nothing to add the slice is returned
// untouched (existing rows are never re-sorted: their order is the database's collation).
func (s *Server) mergeLinkedNotes(ctx context.Context, v viewer, birthdayID int64, notes []noteJSON) ([]noteJSON, error) {
	rows, err := s.Store.ListLinkedNotes(ctx, db.ListLinkedNotesParams{ViewerID: v.user.ID, BirthdayID: birthdayID})
	if err != nil {
		return nil, err
	}
	var linked []noteJSON
	for _, n := range rows {
		if hasNoteBy(notes, n.AuthorEmail) {
			continue
		}
		linked = append(linked, noteJSON{Text: n.Text, Shared: true, AuthorEmail: n.AuthorEmail, Mine: false,
			UpdatedAt: n.UpdatedAt.Time.UTC().Format(time.RFC3339)})
	}
	return insertLinkedNotes(notes, linked), nil
}

func hasNoteBy(notes []noteJSON, email string) bool {
	return slices.ContainsFunc(notes, func(n noteJSON) bool { return n.AuthorEmail == email })
}

// insertLinkedNotes sorts the linked rows by author email (byte order) and inserts each one before the first existing
// non-own row whose email compares greater, scanning the slice as it grows, or appends it when none does.
func insertLinkedNotes(notes, linked []noteJSON) []noteJSON {
	if len(linked) == 0 {
		return notes
	}
	slices.SortFunc(linked, func(a, b noteJSON) int { return strings.Compare(a.AuthorEmail, b.AuthorEmail) })
	for _, l := range linked {
		at := len(notes)
		for i, n := range notes {
			if !n.Mine && strings.Compare(n.AuthorEmail, l.AuthorEmail) > 0 {
				at = i
				break
			}
		}
		notes = slices.Insert(notes, at, l)
	}
	return notes
}
