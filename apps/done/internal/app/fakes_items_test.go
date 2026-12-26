package app

import (
	"context"
	"errors"
	"sort"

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

// seedItem stores an items row (the id is the row's own).
func (s *fakeStore) seedItem(item db.Item) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.items[item.ID] = item
}

// seedItemMember stores an item_members row.
func (s *fakeStore) seedItemMember(m db.ItemMember) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.itemMembers = append(s.itemMembers, m)
}

// seedLog stores a logs row (only its existence matters to the Step 3 reads).
func (s *fakeStore) seedLog(l db.Log) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.logs = append(s.logs, l)
}

func (s *fakeStore) hasLogsLocked(itemID int64) bool {
	for _, l := range s.logs {
		if l.ItemID == itemID {
			return true
		}
	}
	return false
}

// viewerRowLocked joins an item with the viewer's membership, like the SQL. Caller holds s.mu.
func (s *fakeStore) viewerRowLocked(item db.Item, m db.ItemMember) db.GetViewerItemRow {
	return db.GetViewerItemRow{
		ID: item.ID, Name: item.Name, Emoji: item.Emoji, Color: item.Color, Mode: item.Mode, TargetKind: item.TargetKind,
		TargetValue: item.TargetValue, DailyGoal: item.DailyGoal, SharingMode: item.SharingMode,
		CreatedAt: item.CreatedAt, UpdatedAt: item.UpdatedAt, Position: m.Position, ArchivedAt: m.ArchivedAt,
		HasLogs: s.hasLogsLocked(item.ID),
	}
}

// GetViewerItem is pgx.ErrNoRows for a missing item and for a non-member, like the SQL join.
func (s *fakeStore) GetViewerItem(_ context.Context, arg db.GetViewerItemParams) (db.GetViewerItemRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failGetViewerItem != nil {
		return db.GetViewerItemRow{}, s.failGetViewerItem
	}
	item, ok := s.items[arg.ItemID]
	if !ok {
		return db.GetViewerItemRow{}, pgx.ErrNoRows
	}
	for _, m := range s.itemMembers {
		if m.ItemID == arg.ItemID && m.Email == arg.ViewerEmail {
			return s.viewerRowLocked(item, m), nil
		}
	}
	return db.GetViewerItemRow{}, pgx.ErrNoRows
}

// ListViewerItems returns the viewer's rows by position, then item id.
func (s *fakeStore) ListViewerItems(_ context.Context, email string) ([]db.ListViewerItemsRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failListViewerItems != nil {
		return nil, s.failListViewerItems
	}
	var rows []db.GetViewerItemRow
	for _, m := range s.itemMembers {
		if item, ok := s.items[m.ItemID]; ok && m.Email == email {
			rows = append(rows, s.viewerRowLocked(item, m))
		}
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].Position != rows[j].Position {
			return rows[i].Position < rows[j].Position
		}
		return rows[i].ID < rows[j].ID
	})
	var out []db.ListViewerItemsRow // nil when empty, like the generated code
	for _, r := range rows {
		out = append(out, db.ListViewerItemsRow(r))
	}
	return out, nil
}

// ItemHasLogs is true when any logs row exists for the item.
func (s *fakeStore) ItemHasLogs(_ context.Context, itemID int64) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.hasLogsLocked(itemID), nil
}

func (s *fakeStore) ListItemMembers(context.Context, db.ListItemMembersParams) ([]db.ListItemMembersRow, error) {
	return nil, errFakeUnimplemented
}

// CountViewerItems counts the viewer's item_members rows, archived included.
func (s *fakeStore) CountViewerItems(_ context.Context, email string) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failCountViewerItems != nil {
		return 0, s.failCountViewerItems
	}
	var n int64
	for _, m := range s.itemMembers {
		if m.Email == email {
			n++
		}
	}
	return n, nil
}

// insertItemLocked mirrors the SQL (sharing_mode defaults to each) and returns the new id and an undo. Caller holds s.mu.
func (s *fakeStore) insertItemLocked(arg db.InsertItemParams) (int64, undo, error) {
	if s.failInsertItem != nil {
		return 0, nil, s.failInsertItem
	}
	s.lastItemID++
	for _, taken := s.items[s.lastItemID]; taken; _, taken = s.items[s.lastItemID] {
		s.lastItemID++ // never reuse a seeded id
	}
	id := s.lastItemID
	s.items[id] = db.Item{
		ID: id, Name: arg.Name, Emoji: arg.Emoji, Color: arg.Color, Mode: arg.Mode, TargetKind: arg.TargetKind,
		TargetValue: arg.TargetValue, DailyGoal: arg.DailyGoal, SharingMode: "each",
	}
	return id, func() { delete(s.items, id) }, nil
}

// insertItemMemberLocked mirrors the SQL: position is MAX + 1 over the email's rows, 0 for the first. Caller holds s.mu.
func (s *fakeStore) insertItemMemberLocked(arg db.InsertItemMemberParams) (undo, error) {
	if s.failInsertItemMember != nil {
		return nil, s.failInsertItemMember
	}
	var pos int64
	for _, m := range s.itemMembers {
		if m.Email == arg.Email && m.Position+1 > pos {
			pos = m.Position + 1
		}
	}
	s.itemMembers = append(s.itemMembers, db.ItemMember{ItemID: arg.ItemID, Email: arg.Email, Position: pos})
	n := len(s.itemMembers)
	return func() { s.itemMembers = s.itemMembers[:n-1] }, nil
}

// InsertItem outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) InsertItem(_ context.Context, arg db.InsertItemParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id, _, err := s.insertItemLocked(arg)
	return id, err
}

// InsertItemMember outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) InsertItemMember(_ context.Context, arg db.InsertItemMemberParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.insertItemMemberLocked(arg)
	return err
}

func (s *fakeStore) CountItemMembers(context.Context, int64) (int64, error) {
	return 0, errFakeUnimplemented
}
