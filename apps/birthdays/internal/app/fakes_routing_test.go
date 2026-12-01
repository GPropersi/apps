package app

import (
	"context"
	"slices"
	"strings"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// The re-file and routing queries of fakeStore, mirroring sql/queries.sql. test_image.sh runs the real SQL.

// fOverride is a kind_overrides row: one viewer's re-file of one date into one of their kinds.
type fOverride struct{ UserID, BirthdayID, KindID int64 }

// fKindRoute is a kind_routes row.
type fKindRoute struct {
	UserID, KindID int64
	Ntfy           string
	DestIDs        []int64
}

// fDateRoute is a date_routes row.
type fDateRoute struct {
	UserID, BirthdayID int64
	Ntfy               string
	DestIDs            []int64
}

// lockHook is a one-shot hook for LockBirthdayShared and the in-tx visibility re-check: the first call runs fn against
// the in-transaction store (so a test can remove the share or delete the date after the handler's first check), then
// the hook is spent. The pointer is shared by the transaction copies, so it fires once across the whole request.
type lockHook struct {
	fn    func(tx *fakeStore, id int64)
	fired bool
}

// fire runs the hook once; it runs before the existence check so the check sees what the hook changed.
func (s *fakeStore) fireLockHook(id int64) {
	if s.onLockShared == nil || s.onLockShared.fired || s.onLockShared.fn == nil {
		return
	}
	s.onLockShared.fired = true
	s.onLockShared.fn(s, id)
}

func (s *fakeStore) logLock(name string) {
	if s.lockLog != nil {
		*s.lockLog = append(*s.lockLog, name)
	}
}

func (s *fakeStore) overrideOf(userID, birthdayID int64) (fOverride, bool) {
	for _, o := range s.overrides {
		if o.UserID == userID && o.BirthdayID == birthdayID {
			return o, true
		}
	}
	return fOverride{}, false
}

// kindReferenced mirrors the NO ACTION foreign keys: a kind an override or a kind rule points at cannot be deleted.
func (s *fakeStore) kindReferenced(kindID int64) bool {
	for _, o := range s.overrides {
		if o.KindID == kindID {
			return true
		}
	}
	for _, r := range s.kindRoutes {
		if r.KindID == kindID {
			return true
		}
	}
	return false
}

func (s *fakeStore) UpsertKindOverride(_ context.Context, a db.UpsertKindOverrideParams) error {
	if s.failUpsertOverride != nil {
		return s.failUpsertOverride
	}
	for i, o := range s.overrides {
		if o.UserID == a.UserID && o.BirthdayID == a.BirthdayID {
			s.overrides[i].KindID = a.KindID
			return nil
		}
	}
	s.overrides = append(s.overrides, fOverride{UserID: a.UserID, BirthdayID: a.BirthdayID, KindID: a.KindID})
	return nil
}

func (s *fakeStore) DeleteKindOverride(_ context.Context, a db.DeleteKindOverrideParams) error {
	if s.failDeleteOverride != nil {
		return s.failDeleteOverride
	}
	s.overrides = slices.DeleteFunc(s.overrides, func(o fOverride) bool { return o.UserID == a.UserID && o.BirthdayID == a.BirthdayID })
	return nil
}

func (s *fakeStore) RepointKindOverrides(_ context.Context, a db.RepointKindOverridesParams) error {
	if s.failRepointOverrides != nil {
		return s.failRepointOverrides
	}
	for i, o := range s.overrides {
		if o.UserID == a.UserID && o.KindID == a.FromKind {
			s.overrides[i].KindID = a.ToKind
		}
	}
	return nil
}

func (s *fakeStore) DeleteKindOverridesForKind(_ context.Context, a db.DeleteKindOverridesForKindParams) error {
	if s.failDeleteOverridesForKind != nil {
		return s.failDeleteOverridesForKind
	}
	s.overrides = slices.DeleteFunc(s.overrides, func(o fOverride) bool { return o.UserID == a.UserID && o.KindID == a.KindID })
	return nil
}

func (s *fakeStore) userIDByEmail(email string) (int64, bool) {
	u, ok := s.users[email]
	return u.ID, ok
}

func (s *fakeStore) DeleteRecipientKindOverride(_ context.Context, a db.DeleteRecipientKindOverrideParams) error {
	if s.failDeleteRecipientRouting != nil {
		return s.failDeleteRecipientRouting
	}
	if uid, ok := s.userIDByEmail(a.Email); ok {
		s.overrides = slices.DeleteFunc(s.overrides, func(o fOverride) bool { return o.UserID == uid && o.BirthdayID == a.BirthdayID })
	}
	return nil
}

func (s *fakeStore) DeleteRecipientDateRoute(_ context.Context, a db.DeleteRecipientDateRouteParams) error {
	if s.failDeleteRecipientRouting != nil {
		return s.failDeleteRecipientRouting
	}
	if uid, ok := s.userIDByEmail(a.Email); ok {
		s.dateRoutes = slices.DeleteFunc(s.dateRoutes, func(r fDateRoute) bool { return r.UserID == uid && r.BirthdayID == a.BirthdayID })
	}
	return nil
}

// checkRoute mirrors the named CHECK constraints on both route tables.
func checkRoute(ntfy string, ids []int64) error {
	if ntfy != "off" && ntfy != "main" && ntfy != "own" {
		return errFKViolation // any constraint error; handler tests never reach it past validation
	}
	if len(ids) > maxDestinations {
		return errFKViolation
	}
	return nil
}

func (s *fakeStore) UpsertKindRoute(_ context.Context, a db.UpsertKindRouteParams) error {
	if s.failUpsertKindRoute != nil {
		return s.failUpsertKindRoute
	}
	if err := checkRoute(a.Ntfy, a.DestinationIds); err != nil {
		return err
	}
	ids := slices.Clone(a.DestinationIds)
	for i, r := range s.kindRoutes {
		if r.UserID == a.UserID && r.KindID == a.KindID {
			s.kindRoutes[i].Ntfy, s.kindRoutes[i].DestIDs = a.Ntfy, ids
			return nil
		}
	}
	s.kindRoutes = append(s.kindRoutes, fKindRoute{UserID: a.UserID, KindID: a.KindID, Ntfy: a.Ntfy, DestIDs: ids})
	return nil
}

func (s *fakeStore) DeleteKindRoute(_ context.Context, a db.DeleteKindRouteParams) error {
	if s.failDeleteKindRoute != nil {
		return s.failDeleteKindRoute
	}
	s.kindRoutes = slices.DeleteFunc(s.kindRoutes, func(r fKindRoute) bool { return r.UserID == a.UserID && r.KindID == a.KindID })
	return nil
}

func (s *fakeStore) ListKindRoutes(_ context.Context, userID int64) ([]db.ListKindRoutesRow, error) {
	if s.failListKindRoutes != nil {
		return nil, s.failListKindRoutes
	}
	var out []db.ListKindRoutesRow
	for _, r := range s.kindRoutes {
		if r.UserID == userID {
			out = append(out, db.ListKindRoutesRow{KindID: r.KindID, Ntfy: r.Ntfy, DestinationIds: slices.Clone(r.DestIDs)})
		}
	}
	slices.SortFunc(out, func(x, y db.ListKindRoutesRow) int { return int(x.KindID - y.KindID) })
	return out, nil
}

func (s *fakeStore) UpsertDateRoute(_ context.Context, a db.UpsertDateRouteParams) error {
	if s.failUpsertDateRoute != nil {
		return s.failUpsertDateRoute
	}
	if err := checkRoute(a.Ntfy, a.DestinationIds); err != nil {
		return err
	}
	ids := slices.Clone(a.DestinationIds)
	for i, r := range s.dateRoutes {
		if r.UserID == a.UserID && r.BirthdayID == a.BirthdayID {
			s.dateRoutes[i].Ntfy, s.dateRoutes[i].DestIDs = a.Ntfy, ids
			return nil
		}
	}
	s.dateRoutes = append(s.dateRoutes, fDateRoute{UserID: a.UserID, BirthdayID: a.BirthdayID, Ntfy: a.Ntfy, DestIDs: ids})
	return nil
}

func (s *fakeStore) DeleteDateRoute(_ context.Context, a db.DeleteDateRouteParams) error {
	if s.failDeleteDateRoute != nil {
		return s.failDeleteDateRoute
	}
	s.dateRoutes = slices.DeleteFunc(s.dateRoutes, func(r fDateRoute) bool { return r.UserID == a.UserID && r.BirthdayID == a.BirthdayID })
	return nil
}

// ListDateRoutes lists only dates the user can still view, matched by birthday_id, ordered by it.
func (s *fakeStore) ListDateRoutes(_ context.Context, a db.ListDateRoutesParams) ([]db.ListDateRoutesRow, error) {
	if s.failListDateRoutes != nil {
		return nil, s.failListDateRoutes
	}
	var out []db.ListDateRoutesRow
	for _, r := range s.dateRoutes {
		if r.UserID != a.UserID {
			continue
		}
		if b, ok := s.birthdayByID(r.BirthdayID); ok && s.canSee(b, a.UserID, a.ViewerEmail) {
			out = append(out, db.ListDateRoutesRow{BirthdayID: r.BirthdayID, Ntfy: r.Ntfy, DestinationIds: slices.Clone(r.DestIDs)})
		}
	}
	slices.SortFunc(out, func(x, y db.ListDateRoutesRow) int { return int(x.BirthdayID - y.BirthdayID) })
	return out, nil
}

// ListReminderRules returns the viewer's date rule for the birthday, then their kind rule for the kind (at most one each).
func (s *fakeStore) ListReminderRules(_ context.Context, a db.ListReminderRulesParams) ([]db.ListReminderRulesRow, error) {
	if s.failListReminderRules != nil {
		return nil, s.failListReminderRules
	}
	var out []db.ListReminderRulesRow
	for _, r := range s.dateRoutes {
		if r.UserID == a.UserID && r.BirthdayID == a.BirthdayID {
			out = append(out, db.ListReminderRulesRow{Source: "date", Ntfy: r.Ntfy, DestinationIds: slices.Clone(r.DestIDs)})
		}
	}
	for _, r := range s.kindRoutes {
		if r.UserID == a.UserID && r.KindID == a.KindID {
			out = append(out, db.ListReminderRulesRow{Source: "kind", Ntfy: r.Ntfy, DestinationIds: slices.Clone(r.DestIDs)})
		}
	}
	return out, nil
}

func (s *fakeStore) CountOwnDestinationsByIds(_ context.Context, a db.CountOwnDestinationsByIdsParams) (int64, error) {
	if s.failCountDests != nil {
		return 0, s.failCountDests
	}
	var n int64
	for _, d := range s.dests {
		if d.UserID == a.UserID && slices.Contains(a.Ids, d.ID) {
			n++
		}
	}
	return n, nil
}

// ListOwnTopicKinds returns each kind a kind rule or a date rule (by the date's viewer-effective kind, override first)
// names with ntfy 'own', in the Contract order: Birthday, Anniversary, customs by lower(name), Other kinds last.
func (s *fakeStore) ListOwnTopicKinds(_ context.Context, a db.ListOwnTopicKindsParams) ([]db.ListOwnTopicKindsRow, error) {
	if s.failListOwnTopics != nil {
		return nil, s.failListOwnTopics
	}
	ids := map[int64]bool{}
	for _, r := range s.kindRoutes {
		if r.UserID == a.UserID && r.Ntfy == "own" {
			ids[r.KindID] = true
		}
	}
	for _, r := range s.dateRoutes {
		if r.UserID != a.UserID || r.Ntfy != "own" {
			continue
		}
		if b, ok := s.birthdayByID(r.BirthdayID); ok && s.canSee(b, a.UserID, a.ViewerEmail) {
			ids[s.effectiveKind(b, a.UserID).ID] = true
		}
	}
	var out []db.ListOwnTopicKindsRow
	for id := range ids {
		k := s.kindByID(id)
		out = append(out, db.ListOwnTopicKindsRow{ID: k.ID, Name: k.Name})
	}
	rank := func(id int64) int {
		switch id {
		case kindBirthdayID, kindAnniversaryID:
			return 0
		case kindOtherID:
			return 2
		}
		return 1
	}
	slices.SortFunc(out, func(x, y db.ListOwnTopicKindsRow) int {
		if rx, ry := rank(x.ID), rank(y.ID); rx != ry {
			return rx - ry
		}
		if rank(x.ID) == 0 {
			return int(x.ID - y.ID)
		}
		if c := strings.Compare(strings.ToLower(x.Name), strings.ToLower(y.Name)); c != 0 {
			return c
		}
		return int(x.ID - y.ID)
	})
	return out, nil
}
