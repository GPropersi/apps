package app

import (
	"context"
	"errors"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// errListBeforeLock is what the fake's ListViewerPositions returns when it runs without a preceding LockViewerPositions.
var errListBeforeLock = errors.New("fakeStore: ListViewerPositions before LockViewerPositions")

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

// LockItem is the existence check only (the fake has no row locks; lock behaviour is proven in test_pg.sh). It counts
// itself in lockItemCalls and storeCalls.
func (s *fakeStore) LockItem(_ context.Context, id int64) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lockItemCalls++
	s.storeCalls++
	if _, ok := s.items[id]; !ok {
		return 0, pgx.ErrNoRows
	}
	return id, nil
}

// IsItemMember is true when an item_members row exists for the item and email.
func (s *fakeStore) IsItemMember(_ context.Context, arg db.IsItemMemberParams) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failIsItemMember != nil {
		return false, s.failIsItemMember
	}
	for _, m := range s.itemMembers {
		if m.ItemID == arg.ItemID && m.Email == arg.Email {
			return true, nil
		}
	}
	return false, nil
}

// updateItemLocked mirrors the SQL (sharing_mode untouched) and returns the rows affected and an undo. Caller holds s.mu.
func (s *fakeStore) updateItemLocked(arg db.UpdateItemParams) (int64, undo, error) {
	s.storeCalls++
	if s.failUpdateItem != nil {
		return 0, nil, s.failUpdateItem
	}
	old, ok := s.items[arg.ID]
	if !ok {
		return 0, nil, nil
	}
	row := old
	row.Name, row.Emoji, row.Color, row.Mode, row.TargetKind = arg.Name, arg.Emoji, arg.Color, arg.Mode, arg.TargetKind
	row.TargetValue, row.DailyGoal = arg.TargetValue, arg.DailyGoal
	s.items[arg.ID] = row
	if s.failAfterUpdate != nil {
		s.failGetViewerItem = s.failAfterUpdate // the re-read after the write fails
		s.failAfterUpdate = nil                 // one-shot
		return 1, func() { s.items[arg.ID] = old; s.failGetViewerItem = nil }, nil
	}
	return 1, func() { s.items[arg.ID] = old }, nil
}

// UpdateItem outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) UpdateItem(_ context.Context, arg db.UpdateItemParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.updateItemLocked(arg)
	return n, err
}

// setItemSharingModeLocked mirrors the SQL and returns the rows affected and an undo. Caller holds s.mu.
func (s *fakeStore) setItemSharingModeLocked(arg db.SetItemSharingModeParams) (int64, undo, error) {
	s.storeCalls++
	if s.failSetItemSharingMode != nil {
		return 0, nil, s.failSetItemSharingMode
	}
	old, ok := s.items[arg.ID]
	if !ok {
		return 0, nil, nil
	}
	row := old
	row.SharingMode = arg.SharingMode
	s.items[arg.ID] = row
	if s.failAfterSharing != nil {
		prev := s.failGetViewerItem
		s.failGetViewerItem = s.failAfterSharing // the re-read after the write fails
		s.failAfterSharing = nil                 // one-shot
		return 1, func() { s.items[arg.ID] = old; s.failGetViewerItem = prev }, nil
	}
	return 1, func() { s.items[arg.ID] = old }, nil
}

// SetItemSharingMode outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) SetItemSharingMode(_ context.Context, arg db.SetItemSharingModeParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.setItemSharingModeLocked(arg)
	return n, err
}

// setItemArchivedLocked mirrors the SQL for one member and returns the rows affected and an undo. Caller holds s.mu.
func (s *fakeStore) setItemArchivedLocked(arg db.SetItemArchivedParams) (int64, undo, error) {
	s.storeCalls++
	if s.failSetItemArchived != nil {
		return 0, nil, s.failSetItemArchived
	}
	for i, m := range s.itemMembers {
		if m.ItemID != arg.ItemID || m.Email != arg.Email {
			continue
		}
		old := m
		switch {
		case !arg.Archived:
			s.itemMembers[i].ArchivedAt = pgtype.Timestamptz{}
		case !m.ArchivedAt.Valid:
			s.itemMembers[i].ArchivedAt = pgtype.Timestamptz{Time: time.Now(), Valid: true}
		}
		return 1, func() { s.itemMembers[i] = old }, nil
	}
	return 0, nil, nil
}

// SetItemArchived outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) SetItemArchived(_ context.Context, arg db.SetItemArchivedParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.setItemArchivedLocked(arg)
	return n, err
}

// LockViewerPositions is a no-op (the fake has no row locks; lock behaviour is proven in test_pg.sh); it counts itself.
func (s *fakeStore) LockViewerPositions(_ context.Context, _ string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	s.lockPositionsCalls++
	return s.failLockViewerPositions
}

// ListViewerPositions returns the viewer's item ids by position, then item id.
func (s *fakeStore) ListViewerPositions(_ context.Context, email string) ([]int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failListViewerPositions != nil {
		return nil, s.failListViewerPositions
	}
	s.listPositionsCalls++
	if s.listPositionsCalls > s.lockPositionsCalls { // the order must be read only after the locks are taken
		return nil, errListBeforeLock
	}
	var rows []db.ItemMember
	for _, m := range s.itemMembers {
		if m.Email == email {
			rows = append(rows, m)
		}
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].Position != rows[j].Position {
			return rows[i].Position < rows[j].Position
		}
		return rows[i].ItemID < rows[j].ItemID
	})
	var out []int64
	for _, m := range rows {
		out = append(out, m.ItemID)
	}
	return out, nil
}

// setViewerPositionsLocked mirrors the SQL: positions become 0..n-1 following arg.ItemIds, for the email's rows only.
// It returns an undo. Caller holds s.mu.
func (s *fakeStore) setViewerPositionsLocked(arg db.SetViewerPositionsParams) (undo, error) {
	s.storeCalls++
	if s.failSetViewerPositions != nil {
		return nil, s.failSetViewerPositions
	}
	oldPos := map[int]int64{} // touched row index -> its previous position
	for ord, id := range arg.ItemIds {
		for i, m := range s.itemMembers {
			if m.Email == arg.Email && m.ItemID == id {
				oldPos[i] = m.Position
				s.itemMembers[i].Position = int64(ord)
			}
		}
	}
	return func() {
		for i, p := range oldPos {
			s.itemMembers[i].Position = p
		}
	}, nil
}

// SetViewerPositions outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) SetViewerPositions(_ context.Context, arg db.SetViewerPositionsParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.setViewerPositionsLocked(arg)
	return err
}

// deleteItemMemberLocked mirrors the SQL: removes the email's row on the item, returns the rows affected and an undo.
// Caller holds s.mu.
func (s *fakeStore) deleteItemMemberLocked(arg db.DeleteItemMemberParams) (int64, undo, error) {
	s.storeCalls++
	if s.failDeleteItemMember != nil {
		return 0, nil, s.failDeleteItemMember
	}
	old := s.itemMembers
	kept := make([]db.ItemMember, 0, len(old))
	for _, m := range old {
		if m.ItemID != arg.ItemID || m.Email != arg.Email {
			kept = append(kept, m)
		}
	}
	n := int64(len(old) - len(kept))
	s.itemMembers = kept
	return n, func() { s.itemMembers = old }, nil
}

// DeleteItemMember outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) DeleteItemMember(_ context.Context, arg db.DeleteItemMemberParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteItemMemberLocked(arg)
	return n, err
}

// deleteMemberLogsLocked mirrors the SQL and returns an undo. Caller holds s.mu.
func (s *fakeStore) deleteMemberLogsLocked(arg db.DeleteMemberLogsParams) (undo, error) {
	s.storeCalls++
	if s.failDeleteMemberLogs != nil {
		return nil, s.failDeleteMemberLogs
	}
	old := s.logs
	kept := make([]db.Log, 0, len(old))
	for _, l := range old {
		if l.ItemID != arg.ItemID || l.Email != arg.Email {
			kept = append(kept, l)
		}
	}
	s.logs = kept
	return func() { s.logs = old }, nil
}

// DeleteMemberLogs outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) DeleteMemberLogs(_ context.Context, arg db.DeleteMemberLogsParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.deleteMemberLogsLocked(arg)
	return err
}

// deleteMemberAppliedOpsLocked mirrors the SQL and returns an undo. Caller holds s.mu.
func (s *fakeStore) deleteMemberAppliedOpsLocked(arg db.DeleteMemberAppliedOpsParams) (undo, error) {
	s.storeCalls++
	if s.failDeleteMemberOps != nil {
		return nil, s.failDeleteMemberOps
	}
	old := s.appliedOps
	kept := make([]db.AppliedOp, 0, len(old))
	for _, o := range old {
		if o.ItemID != arg.ItemID || o.Email != arg.Email {
			kept = append(kept, o)
		}
	}
	s.appliedOps = kept
	return func() { s.appliedOps = old }, nil
}

// DeleteMemberAppliedOps outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) DeleteMemberAppliedOps(_ context.Context, arg db.DeleteMemberAppliedOpsParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.deleteMemberAppliedOpsLocked(arg)
	return err
}

// deleteItemLocked mirrors the SQL and its ON DELETE CASCADE: the item's members, logs and applied ops go too. It
// returns an undo. Caller holds s.mu.
func (s *fakeStore) deleteItemLocked(id int64) (undo, error) {
	s.storeCalls++
	if s.failDeleteItem != nil {
		return nil, s.failDeleteItem
	}
	oldItem, had := s.items[id]
	oldMembers, oldLogs, oldOps := s.itemMembers, s.logs, s.appliedOps
	delete(s.items, id)
	s.itemMembers = filterOut(oldMembers, func(m db.ItemMember) bool { return m.ItemID == id })
	s.logs = filterOut(oldLogs, func(l db.Log) bool { return l.ItemID == id })
	s.appliedOps = filterOut(oldOps, func(o db.AppliedOp) bool { return o.ItemID == id })
	return func() {
		if had {
			s.items[id] = oldItem
		}
		s.itemMembers, s.logs, s.appliedOps = oldMembers, oldLogs, oldOps
	}, nil
}

// filterOut returns a new slice without the elements drop selects.
func filterOut[T any](in []T, drop func(T) bool) []T {
	out := make([]T, 0, len(in))
	for _, v := range in {
		if !drop(v) {
			out = append(out, v)
		}
	}
	return out
}

// DeleteItem outside a transaction (no undo); inside one, txStore's override records the inverse.
func (s *fakeStore) DeleteItem(_ context.Context, id int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.deleteItemLocked(id)
	return err
}

// seedAppliedOp stores an applied_ops row.
func (s *fakeStore) seedAppliedOp(o db.AppliedOp) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.appliedOps = append(s.appliedOps, o)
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
	s.storeCalls++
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
	s.storeCalls++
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
	s.storeCalls++
	return s.hasLogsLocked(itemID), nil
}

// ListItemMembers mirrors the SQL: rows only when the viewer has a membership row, ordered by join time then email;
// Pending is true when the email has no members row.
func (s *fakeStore) ListItemMembers(_ context.Context, arg db.ListItemMembersParams) ([]db.ListItemMembersRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failListItemMembers != nil {
		return nil, s.failListItemMembers
	}
	var rows []db.ItemMember
	viewerIn := false
	for _, m := range s.itemMembers {
		if m.ItemID != arg.ItemID {
			continue
		}
		rows = append(rows, m)
		if m.Email == arg.ViewerEmail {
			viewerIn = true
		}
	}
	if !viewerIn {
		return nil, nil
	}
	sort.Slice(rows, func(i, j int) bool {
		if !rows[i].JoinedAt.Time.Equal(rows[j].JoinedAt.Time) {
			return rows[i].JoinedAt.Time.Before(rows[j].JoinedAt.Time)
		}
		return rows[i].Email < rows[j].Email
	})
	out := make([]db.ListItemMembersRow, 0, len(rows))
	for _, m := range rows {
		out = append(out, db.ListItemMembersRow{Email: m.Email, JoinedAt: m.JoinedAt, Pending: !s.members[m.Email]})
	}
	return out, nil
}

// CountViewerItems counts the viewer's item_members rows, archived included.
func (s *fakeStore) CountViewerItems(_ context.Context, email string) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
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
	s.storeCalls++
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
	s.storeCalls++
	if s.failInsertItemMember != nil {
		return nil, s.failInsertItemMember
	}
	var pos int64
	for _, m := range s.itemMembers {
		if m.Email == arg.Email && m.Position+1 > pos {
			pos = m.Position + 1
		}
	}
	s.joinSeq++ // monotonic, so join order is deterministic
	joined := pgtype.Timestamptz{Time: time.Unix(1_800_000_000+s.joinSeq, 0).UTC(), Valid: true}
	s.itemMembers = append(s.itemMembers, db.ItemMember{ItemID: arg.ItemID, Email: arg.Email, Position: pos, JoinedAt: joined})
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

// CountItemMembers counts the item's item_members rows, pending and archived included.
func (s *fakeStore) CountItemMembers(_ context.Context, itemID int64) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.storeCalls++
	if s.failCountItemMembers != nil {
		return 0, s.failCountItemMembers
	}
	var n int64
	for _, m := range s.itemMembers {
		if m.ItemID == itemID {
			n++
		}
	}
	return n, nil
}
