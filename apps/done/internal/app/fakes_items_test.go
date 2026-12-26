package app

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// errFakeUnimplemented is what the fake's not-yet-needed item queries return: a handler test that reaches one fails
// loudly instead of reading a zero value.
var errFakeUnimplemented = errors.New("fakeStore: query not implemented yet")

// GetUserSettings returns the seeded row, pgx.ErrNoRows when the email has none, or the injected error.
func (s *fakeStore) GetUserSettings(_ context.Context, email string) (db.UserSetting, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failGetUserSettings != nil {
		return db.UserSetting{}, s.failGetUserSettings
	}
	row, ok := s.userSettings[email]
	if !ok {
		return db.UserSetting{}, pgx.ErrNoRows
	}
	return row, nil
}

// seedUserSettings stores a user_settings row directly.
func (s *fakeStore) seedUserSettings(row db.UserSetting) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.userSettings[row.Email] = row
}

// ensureUserSettingsLocked inserts the default row when absent and returns its undo (nil when nothing changed). Caller
// holds s.mu.
func (s *fakeStore) ensureUserSettingsLocked(email string) undo {
	if _, ok := s.userSettings[email]; ok {
		return nil
	}
	s.userSettings[email] = defaultSettings(email)
	return func() { delete(s.userSettings, email) }
}

// updateUserSettingsLocked mirrors the SQL: a nil narg keeps the column and time_zone_confirmed turns true when
// time_zone was supplied. It returns the new row and an undo. Caller holds s.mu.
func (s *fakeStore) updateUserSettingsLocked(arg db.UpdateUserSettingsParams) (db.UserSetting, undo, error) {
	if s.failUpdateUserSettings != nil {
		return db.UserSetting{}, nil, s.failUpdateUserSettings
	}
	old, ok := s.userSettings[arg.Email]
	if !ok {
		return db.UserSetting{}, nil, pgx.ErrNoRows
	}
	row := old
	if arg.TimeZone.Valid {
		row.TimeZone = arg.TimeZone.String
	}
	if arg.DayEndsAt.Valid {
		row.DayEndsAt = arg.DayEndsAt.Int16
	}
	if arg.WeekStart.Valid {
		row.WeekStart = arg.WeekStart.String
	}
	if arg.TapMode.Valid {
		row.TapMode = arg.TapMode.String
	}
	if arg.Celebration.Valid {
		row.Celebration = arg.Celebration.String
	}
	if arg.Haptics.Valid {
		row.Haptics = arg.Haptics.Bool
	}
	if arg.TileLook.Valid {
		row.TileLook = arg.TileLook.String
	}
	if arg.Scheme.Valid {
		row.Scheme = arg.Scheme.String
	}
	row.TimeZoneConfirmed = row.TimeZoneConfirmed || arg.TimeZone.Valid
	s.userSettings[arg.Email] = row
	return row, func() { s.userSettings[arg.Email] = old }, nil
}

// EnsureUserSettings outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) EnsureUserSettings(_ context.Context, email string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureUserSettingsLocked(email)
	return nil
}

// UpdateUserSettings outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) UpdateUserSettings(_ context.Context, arg db.UpdateUserSettingsParams) (db.UserSetting, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, _, err := s.updateUserSettingsLocked(arg)
	return row, err
}

func (s *fakeStore) LockItem(context.Context, int64) (int64, error) {
	return 0, errFakeUnimplemented
}

func (s *fakeStore) IsItemMember(context.Context, db.IsItemMemberParams) (bool, error) {
	return false, errFakeUnimplemented
}

func (s *fakeStore) GetViewerItem(context.Context, db.GetViewerItemParams) (db.GetViewerItemRow, error) {
	return db.GetViewerItemRow{}, errFakeUnimplemented
}

func (s *fakeStore) ListViewerItems(context.Context, string) ([]db.ListViewerItemsRow, error) {
	return nil, errFakeUnimplemented
}

func (s *fakeStore) ListItemMembers(context.Context, db.ListItemMembersParams) ([]db.ListItemMembersRow, error) {
	return nil, errFakeUnimplemented
}

func (s *fakeStore) CountViewerItems(context.Context, string) (int64, error) {
	return 0, errFakeUnimplemented
}

func (s *fakeStore) CountItemMembers(context.Context, int64) (int64, error) {
	return 0, errFakeUnimplemented
}
