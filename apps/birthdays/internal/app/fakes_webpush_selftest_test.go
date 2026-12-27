package app

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// Self-test of the web push fake knobs and query emulation, so a fake bug surfaces here and not in a later step.

func wpInsert(s *fakeStore, user int64, fp string) (db.InsertDestinationRow, error) {
	return s.InsertDestination(context.Background(), db.InsertDestinationParams{
		UserID: user, NotifsID: 1, Kind: "webpush", Label: "l", Hint: "h", Fingerprint: pgtype.Text{String: fp, Valid: true}})
}

func inTx(t *testing.T, s *fakeStore, fn func(tx *fakeStore)) {
	t.Helper()
	if err := s.InTx(context.Background(), func(q db.Querier) error { fn(q.(*fakeStore)); return nil }); err != nil {
		t.Fatal(err)
	}
}

func TestFakeWebPushKnobsFireOnlyOnTxCopyAndOnce(t *testing.T) {
	ctx := context.Background()
	s := newFakeStore()
	row, err := wpInsert(s, 1, "fp")
	if err != nil {
		t.Fatal(err)
	}
	s.fpMiss, s.updateNoRows, s.insert23505NoRow = &oneShot{}, &oneShot{}, &oneShot{}
	get := db.GetOwnWebPushByFingerprintParams{UserID: 1, Fingerprint: "fp"}
	upd := db.UpdateOwnWebPushDestinationParams{NotifsID: 2, Label: "n", Fingerprint: "fp", Hint: "h", DestinationID: row.ID, UserID: 1}

	// Outer store: nothing fires or is consumed.
	if _, err := s.GetOwnWebPushByFingerprint(ctx, get); err != nil {
		t.Fatalf("outer lookup: %v", err)
	}
	if _, err := s.UpdateOwnWebPushDestination(ctx, upd); err != nil {
		t.Fatalf("outer update: %v", err)
	}
	if _, err := wpInsert(s, 2, "other"); err != nil {
		t.Fatalf("outer insert: %v", err)
	}
	if s.fpMiss.fired.Load() || s.updateNoRows.fired.Load() || s.insert23505NoRow.fired.Load() {
		t.Fatal("a knob fired on the outer store")
	}

	// Transaction copy: each fires once, then behaves normally.
	inTx(t, s, func(tx *fakeStore) {
		if _, err := tx.GetOwnWebPushByFingerprint(ctx, get); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("tx lookup err = %v, want ErrNoRows", err)
		}
		if _, err := tx.GetOwnWebPushByFingerprint(ctx, get); err != nil {
			t.Fatalf("second tx lookup: %v", err)
		}
		if _, err := tx.UpdateOwnWebPushDestination(ctx, upd); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("tx update err = %v, want ErrNoRows", err)
		}
		if _, err := tx.UpdateOwnWebPushDestination(ctx, upd); err != nil {
			t.Fatalf("second tx update: %v", err)
		}
		if _, err := wpInsert(tx, 3, "third"); err == nil {
			t.Fatal("tx insert: want the injected 23505")
		}
		if _, err := wpInsert(tx, 3, "third"); err != nil {
			t.Fatalf("second tx insert: %v", err)
		}
	})
}

func TestFakeWebPushQueries(t *testing.T) {
	ctx := context.Background()
	s := newFakeStore()
	row, err := wpInsert(s, 1, "fp")
	if err != nil {
		t.Fatal(err)
	}
	_, err = wpInsert(s, 1, "fp")
	var pg *pgconn.PgError
	if !errors.As(err, &pg) || pg.Code != "23505" {
		t.Fatalf("duplicate (user, fingerprint) err = %v, want PgError 23505", err)
	}
	if _, err := wpInsert(s, 2, "fp"); err != nil {
		t.Fatalf("same fingerprint under another user: %v", err)
	}
	upd := db.UpdateOwnWebPushDestinationParams{NotifsID: 2, Label: "n", Fingerprint: "fp", Hint: "h", DestinationID: row.ID, UserID: 2}
	if _, err := s.UpdateOwnWebPushDestination(ctx, upd); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("another user's id: err = %v, want ErrNoRows", err)
	}
	s.dests = append(s.dests, fDest{ID: 99, UserID: 1, NotifsID: 5, Kind: "discord", Label: "d"})
	upd.UserID, upd.DestinationID = 1, 99
	if _, err := s.UpdateOwnWebPushDestination(ctx, upd); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("non-webpush row: err = %v, want ErrNoRows", err)
	}
}

func TestFakeOnLockUserEditsTxCopyAndSurvivesCommit(t *testing.T) {
	s := newFakeStore()
	u, err := s.UpsertUser(context.Background(), "a@example.test")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := wpInsert(s, u.ID, "fp"); err != nil {
		t.Fatal(err)
	}
	s.onLockUser = &lockHook{fn: func(tx *fakeStore, _ int64) { tx.dests[0].Label = "edited" }}
	inTx(t, s, func(tx *fakeStore) {
		if _, err := tx.LockUser(context.Background(), u.ID); err != nil {
			t.Fatal(err)
		}
		if tx.dests[0].Label != "edited" {
			t.Fatal("the hook did not edit the tx copy")
		}
		if s.dests[0].Label == "edited" {
			t.Fatal("the hook edited the outer store before commit")
		}
	})
	if s.dests[0].Label != "edited" || !s.onLockUser.fired {
		t.Fatalf("after commit label = %q fired = %v, want the edit kept", s.dests[0].Label, s.onLockUser.fired)
	}
}
