package app

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// TestFakeSendHours pins the fake's send-hour queries to the SQL they mirror (access check, replace, per-viewer rows,
// recipient delete, transaction rollback), so later steps can rely on them.
func TestFakeSendHours(t *testing.T) {
	ctx := context.Background()
	s := newFakeStore()
	s.seedUsers("o@example.test", "f@example.test")
	s.birthdays = []fBirthday{{ID: 1, OwnerID: 1, Name: "A", Month: 1, Day: 2}, {ID: 2, OwnerID: 1, Name: "B", Month: 3, Day: 4}}
	s.shares = []fShare{{BirthdayID: 1, Email: "f@example.test"}}

	if _, err := s.UpsertViewerSendHour(ctx, db.UpsertViewerSendHourParams{UserID: 2, SendHour: 5, BirthdayID: 2, ViewerEmail: "f@example.test"}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("invisible date: err = %v, want ErrNoRows", err)
	}
	for _, p := range []db.UpsertViewerSendHourParams{
		{UserID: 1, SendHour: 5, BirthdayID: 1, ViewerEmail: "o@example.test"},
		{UserID: 2, SendHour: 20, BirthdayID: 1, ViewerEmail: "f@example.test"},
		{UserID: 1, SendHour: 6, BirthdayID: 1, ViewerEmail: "o@example.test"},
	} {
		if _, err := s.UpsertViewerSendHour(ctx, p); err != nil {
			t.Fatalf("upsert %+v: %v", p, err)
		}
	}
	if len(s.sendHours) != 2 {
		t.Fatalf("rows = %d, want 2 (a second upsert replaces)", len(s.sendHours))
	}
	o := s.viewerRow(s.birthdays[0], 1).SendHourOverride
	f := s.viewerRow(s.birthdays[0], 2).SendHourOverride
	if !o.Valid || o.Int16 != 6 || !f.Valid || f.Int16 != 20 {
		t.Fatalf("viewer overrides = %+v / %+v, want 6 / 20", o, f)
	}
	if err := s.InTx(ctx, func(q db.Querier) error {
		if err := q.DeleteRecipientSendHour(ctx, db.DeleteRecipientSendHourParams{Email: "f@example.test", BirthdayID: 1}); err != nil {
			return err
		}
		return errors.New("rollback")
	}); err == nil || len(s.sendHours) != 2 {
		t.Fatalf("a failed transaction must keep both rows, got %d", len(s.sendHours))
	}
	if err := s.DeleteRecipientSendHour(ctx, db.DeleteRecipientSendHourParams{Email: "f@example.test", BirthdayID: 1}); err != nil {
		t.Fatal(err)
	}
	if len(s.sendHours) != 1 || s.sendHours[0].UserID != 1 {
		t.Fatalf("recipient delete left %+v, want only the owner's row", s.sendHours)
	}
}
