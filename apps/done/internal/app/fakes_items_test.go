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
