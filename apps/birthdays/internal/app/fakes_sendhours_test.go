package app

import (
	"context"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

// The date_send_hours queries of fakeStore: one send-hour override per (viewer, birthday), mirroring sql/queries.sql.

type fSendHour struct {
	UserID, BirthdayID int64
	SendHour           int16
}

// testUser is a db.User with the real column defaults (send hour 7, Pacific zone) for fixtures that seed users directly.
func testUser(id int64, email string) db.User {
	return db.User{ID: id, Email: email, SendHour: 7, TimeZone: platform.ScheduleZoneName, DefaultNtfy: "main"}
}

// testUserNtfy is testUser with a provisioned ntfy id ("" = valid but empty, as the prefilter tests need).
func testUserNtfy(id int64, email, ntfy string) db.User {
	u := testUser(id, email)
	u.NtfyUserID = pgtype.Text{String: ntfy, Valid: true}
	return u
}

// sendHourOf is the viewer's own override on a date (the zero Int2 when none).
func (s *fakeStore) sendHourOf(userID, birthdayID int64) pgtype.Int2 {
	for _, h := range s.sendHours {
		if h.UserID == userID && h.BirthdayID == birthdayID {
			return pgtype.Int2{Int16: h.SendHour, Valid: true}
		}
	}
	return pgtype.Int2{}
}

// effectiveSendHour mirrors COALESCE(dh.send_hour, u.send_hour).
func (s *fakeStore) effectiveSendHour(u db.User, birthdayID int64) int16 {
	if o := s.sendHourOf(u.ID, birthdayID); o.Valid {
		return o.Int16
	}
	return u.SendHour
}

func (s *fakeStore) UpsertViewerSendHour(_ context.Context, a db.UpsertViewerSendHourParams) (int16, error) {
	if s.failUpsertSendHour != nil {
		return 0, s.failUpsertSendHour
	}
	b, ok := s.birthdayByID(a.BirthdayID)
	if !ok || !s.canSee(b, a.UserID, a.ViewerEmail) {
		return 0, pgx.ErrNoRows
	}
	for i, h := range s.sendHours {
		if h.UserID == a.UserID && h.BirthdayID == b.ID {
			s.sendHours[i].SendHour = a.SendHour
			return a.SendHour, nil
		}
	}
	s.sendHours = append(s.sendHours, fSendHour{UserID: a.UserID, BirthdayID: b.ID, SendHour: a.SendHour})
	return a.SendHour, nil
}

func (s *fakeStore) DeleteViewerSendHour(_ context.Context, a db.DeleteViewerSendHourParams) error {
	if s.failDeleteSendHour != nil {
		return s.failDeleteSendHour
	}
	s.sendHours = slices.DeleteFunc(s.sendHours, func(h fSendHour) bool { return h.UserID == a.UserID && h.BirthdayID == a.BirthdayID })
	return nil
}

func (s *fakeStore) DeleteRecipientSendHour(_ context.Context, a db.DeleteRecipientSendHourParams) error {
	if s.failDeleteRecipientRouting != nil {
		return s.failDeleteRecipientRouting
	}
	if uid, ok := s.userIDByEmail(a.Email); ok {
		s.sendHours = slices.DeleteFunc(s.sendHours, func(h fSendHour) bool { return h.UserID == uid && h.BirthdayID == a.BirthdayID })
	}
	return nil
}
