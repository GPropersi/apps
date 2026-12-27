//go:build integration

package app

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

func tapPatch(mode string) db.UpdateUserSettingsParams {
	return db.UpdateUserSettingsParams{TapMode: pgtype.Text{String: mode, Valid: true}}
}

func zonePatch(zone string) db.UpdateUserSettingsParams {
	return db.UpdateUserSettingsParams{TimeZone: pgtype.Text{String: zone, Valid: true}}
}

func TestPGSettingsFirstPatchCreatesRowWithDefaults(t *testing.T) {
	be, _ := newTestDB(t)
	ctx := context.Background()
	const email = "a@t.test"

	got, isDefault, err := loadSettings(ctx, be, email)
	if err != nil || !isDefault || got != defaultSettings(email) {
		t.Fatalf("GET before PATCH = %+v isDefault=%v err=%v, want defaults and true", got, isDefault, err)
	}

	row, err := patchUserSettings(ctx, be, email, tapPatch("hold"))
	if err != nil {
		t.Fatal(err)
	}
	want := defaultSettings(email)
	want.TapMode = "hold"
	row.UpdatedAt = want.UpdatedAt
	if row != want {
		t.Fatalf("first PATCH row = %+v, want %+v", row, want)
	}

	if _, err := patchUserSettings(ctx, be, email, db.UpdateUserSettingsParams{DayEndsAt: pgtype.Int2{Int16: 5, Valid: true}}); err != nil {
		t.Fatal(err)
	}
	stored, isDefault, err := loadSettings(ctx, be, email)
	if err != nil || !isDefault {
		t.Fatalf("after non-zone PATCHes isDefault=%v err=%v, want true", isDefault, err)
	}
	if stored.TapMode != "hold" || stored.DayEndsAt != 5 || stored.TimeZoneConfirmed {
		t.Fatalf("second PATCH lost the first or confirmed the zone: %+v", stored)
	}
}

func TestPGSettingsTimeZoneConfirmation(t *testing.T) {
	be, _ := newTestDB(t)
	ctx := context.Background()

	// A first PATCH (no row yet) that includes time_zone confirms it.
	row, err := patchUserSettings(ctx, be, "first@t.test", zonePatch("Europe/Paris"))
	if err != nil || !row.TimeZoneConfirmed || row.TimeZone != "Europe/Paris" {
		t.Fatalf("first PATCH with zone = %+v err=%v, want confirmed Europe/Paris", row, err)
	}
	_, isDefault, err := loadSettings(ctx, be, "first@t.test")
	if err != nil || isDefault {
		t.Fatalf("GET after zone PATCH isDefault=%v err=%v, want false", isDefault, err)
	}
	// A later PATCH of another field leaves it confirmed.
	row, err = patchUserSettings(ctx, be, "first@t.test", tapPatch("hold"))
	if err != nil || !row.TimeZoneConfirmed {
		t.Fatalf("later non-zone PATCH = %+v err=%v, want still confirmed", row, err)
	}

	// A non-zone PATCH creates the row unconfirmed; a zone PATCH (even the same zone) then confirms it.
	row, err = patchUserSettings(ctx, be, "second@t.test", tapPatch("hold"))
	if err != nil || row.TimeZoneConfirmed {
		t.Fatalf("non-zone PATCH = %+v err=%v, want unconfirmed", row, err)
	}
	row, err = patchUserSettings(ctx, be, "second@t.test", zonePatch(defaultSettings("").TimeZone))
	if err != nil || !row.TimeZoneConfirmed {
		t.Fatalf("zone PATCH equal to the current zone = %+v err=%v, want confirmed", row, err)
	}
}

// TestPGSettingsPatchWaitsForUncommittedFirstRow: tx A inserts the person's row and stays open; the PATCH blocks in
// EnsureUserSettings on A's uncommitted key, then merges onto A's row once A commits.
func TestPGSettingsPatchWaitsForUncommittedFirstRow(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	const email = "race@t.test"

	txA, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = txA.Rollback(context.Background()) }) // no-op after the commit below
	var pidA int32
	if err := txA.QueryRow(ctx, "SELECT pg_backend_pid()").Scan(&pidA); err != nil {
		t.Fatal(err)
	}
	if _, err := txA.Exec(ctx, `INSERT INTO user_settings (email, time_zone, day_ends_at, celebration, tap_mode)
		VALUES ($1, 'Europe/Paris', 5, 'off', 'hold')`, email); err != nil {
		t.Fatal(err)
	}

	type result struct {
		row db.UserSetting
		err error
	}
	done := make(chan result, 1)
	go func() {
		row, err := patchUserSettings(ctx, be, email, tapPatch("tap"))
		done <- result{row, err}
	}()

	waitForLockWaiter(t, pool, pidA)
	select {
	case r := <-done:
		t.Fatalf("PATCH returned before tx A committed: %+v %v", r.row, r.err)
	default:
	}
	if err := txA.Commit(ctx); err != nil {
		t.Fatal(err)
	}

	var r result
	select {
	case r = <-done:
	case <-time.After(30 * time.Second):
		t.Fatal("PATCH did not finish after tx A committed")
	}
	if r.err != nil {
		t.Fatalf("patchUserSettings: %v", r.err)
	}
	if r.row.TimeZoneConfirmed {
		t.Fatalf("returned row confirmed the zone: %+v", r.row)
	}
	stored, _, err := loadSettings(ctx, be, email)
	if err != nil {
		t.Fatal(err)
	}
	if stored.TapMode != "tap" || stored.TimeZone != "Europe/Paris" || stored.DayEndsAt != 5 || stored.Celebration != "off" {
		t.Fatalf("stored = %+v, want tap_mode from the PATCH and A's other columns", stored)
	}
}
