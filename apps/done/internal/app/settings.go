package app

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// defaultSettings is the settings of someone with no user_settings row. Every value mirrors the column default in
// migrations/00002_user_settings.sql (an integration test proves they agree). UpdatedAt is left as the zero time:
// callers must not read it.
func defaultSettings(email string) db.UserSetting {
	return db.UserSetting{
		Email:       email,
		TimeZone:    "America/Los_Angeles",
		DayEndsAt:   3,
		WeekStart:   "monday",
		TapMode:     "tap",
		Celebration: "goals",
		Haptics:     true,
		TileLook:    "tint",
		Scheme:      "confetti",
	}
}

// loadSettings returns the stored settings, or the defaults when the email has no row. Any other error is returned.
func loadSettings(ctx context.Context, q db.Querier, email string) (db.UserSetting, error) {
	row, err := q.GetUserSettings(ctx, email)
	if errors.Is(err, pgx.ErrNoRows) {
		return defaultSettings(email), nil
	}
	if err != nil {
		return db.UserSetting{}, err
	}
	return row, nil
}
