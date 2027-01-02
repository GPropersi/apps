package app

import (
	"context"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// ---- snoozes, the sent-reminder record and the scan reads on the live store (each call takes mu for itself) ----------------
// Mirrored from the schema (00009_reminders.sql): the composite foreign key (todo_id, trip_id) to todos with ON DELETE
// CASCADE (a deleted to-do or trip takes its snoozes and reminder rows), the primary keys (todo_id, email) and
// (todo_id, email, local_date), the lowercase-email CHECKs and the outcome CHECK. failTodoStore fails every query here. The
// scan reads mirror the SQL joins: a current assignee who is a current member, an open to-do, an active trip or a draft trip
// with the person as its owner, and the person_settings defaults (Pacific, hour 7) when the person has no row.

var (
	errTodoReminderExists = &pgconn.PgError{Code: "23505", ConstraintName: "todo_reminders_pkey"}
)

// snoozeOf finds the stored snooze of (todo, email).
func (s *fakeStore) snoozeIndexLocked(todoID int64, email string) int {
	for i, sn := range s.todoSnoozes {
		if sn.TodoID == todoID && sn.Email == email {
			return i
		}
	}
	return -1
}

func (s *fakeStore) UpsertOwnSnooze(_ context.Context, arg db.UpsertOwnSnoozeParams) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.upsertSnoozeLocked(arg)
	return err
}

func (s *fakeStore) upsertSnoozeLocked(arg db.UpsertOwnSnoozeParams) (undo, error) {
	if s.failTodoStore != nil {
		return nil, s.failTodoStore
	}
	if arg.Email != strings.ToLower(arg.Email) {
		return nil, todoCheckViolation("todo_snoozes_email_check")
	}
	if err := s.todoFKViolationLocked(arg.TodoID, arg.TripID, "todo_snoozes_todo_fkey"); err != nil {
		return nil, err
	}
	row := db.TodoSnooze{TodoID: arg.TodoID, TripID: arg.TripID, Email: arg.Email, Until: arg.Until, UpdatedAt: now()}
	if i := s.snoozeIndexLocked(arg.TodoID, arg.Email); i >= 0 {
		prev := s.todoSnoozes[i]
		s.todoSnoozes[i] = row
		return func() { s.putSnoozeLocked(prev) }, nil
	}
	s.todoSnoozes = append(s.todoSnoozes, row)
	return func() {
		s.removeSnoozesLocked(func(x db.TodoSnooze) bool { return x.TodoID == row.TodoID && x.Email == row.Email })
	}, nil
}

// putSnoozeLocked restores a snooze row (undo body, never consults the fail switches).
func (s *fakeStore) putSnoozeLocked(row db.TodoSnooze) {
	if i := s.snoozeIndexLocked(row.TodoID, row.Email); i >= 0 {
		s.todoSnoozes[i] = row
		return
	}
	s.todoSnoozes = append(s.todoSnoozes, row)
}

// removeSnoozesLocked removes the snooze rows matching drop and returns them.
func (s *fakeStore) removeSnoozesLocked(drop func(db.TodoSnooze) bool) []db.TodoSnooze {
	var gone []db.TodoSnooze
	kept := s.todoSnoozes[:0:0]
	for _, sn := range s.todoSnoozes {
		if drop(sn) {
			gone = append(gone, sn)
		} else {
			kept = append(kept, sn)
		}
	}
	s.todoSnoozes = kept
	return gone
}

// deleteSnoozesLocked is the failing-switch-aware delete of the rows matching drop.
func (s *fakeStore) deleteSnoozesLocked(drop func(db.TodoSnooze) bool) (int64, undo, error) {
	if s.failTodoStore != nil {
		return 0, nil, s.failTodoStore
	}
	gone := s.removeSnoozesLocked(drop)
	return int64(len(gone)), func() { s.todoSnoozes = append(s.todoSnoozes, gone...) }, nil
}

func (s *fakeStore) DeleteOwnSnooze(_ context.Context, arg db.DeleteOwnSnoozeParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteOwnSnoozeLocked(arg)
	return n, err
}

func (s *fakeStore) deleteOwnSnoozeLocked(arg db.DeleteOwnSnoozeParams) (int64, undo, error) {
	return s.deleteSnoozesLocked(func(x db.TodoSnooze) bool {
		return x.TodoID == arg.TodoID && x.TripID == arg.TripID && x.Email == arg.Email
	})
}

func (s *fakeStore) ListOwnSnoozes(_ context.Context, arg db.ListOwnSnoozesParams) ([]db.ListOwnSnoozesRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTodoStore != nil {
		return nil, s.failTodoStore
	}
	out := []db.ListOwnSnoozesRow{}
	for _, sn := range s.todoSnoozes {
		if sn.TripID == arg.TripID && sn.Email == arg.Email {
			out = append(out, db.ListOwnSnoozesRow{TodoID: sn.TodoID, Until: sn.Until})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].TodoID < out[j].TodoID })
	return out, nil
}

func (s *fakeStore) DeleteUnassignedSnoozes(_ context.Context, arg db.DeleteUnassignedSnoozesParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteUnassignedSnoozesLocked(arg)
	return n, err
}

// deleteUnassignedSnoozesLocked drops the to-do's snoozes of people with no assignee row on it.
func (s *fakeStore) deleteUnassignedSnoozesLocked(arg db.DeleteUnassignedSnoozesParams) (int64, undo, error) {
	return s.deleteSnoozesLocked(func(x db.TodoSnooze) bool {
		if x.TodoID != arg.TodoID || x.TripID != arg.TripID {
			return false
		}
		for _, a := range s.todoAssignees {
			if a.TodoID == x.TodoID && a.Email == x.Email {
				return false
			}
		}
		return true
	})
}

func (s *fakeStore) DeleteMemberSnoozes(_ context.Context, arg db.DeleteMemberSnoozesParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteMemberSnoozesLocked(arg)
	return n, err
}

func (s *fakeStore) deleteMemberSnoozesLocked(arg db.DeleteMemberSnoozesParams) (int64, undo, error) {
	email := strings.ToLower(arg.Email)
	return s.deleteSnoozesLocked(func(x db.TodoSnooze) bool { return x.TripID == arg.TripID && x.Email == email })
}

// ---- the sent-reminder record --------------------------------------------------------------------------------------------

func (s *fakeStore) InsertTodoReminderIfMember(_ context.Context, arg db.InsertTodoReminderIfMemberParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.insertReminderLocked(arg)
	return n, err
}

// insertReminderLocked mirrors the INSERT ... SELECT: no row when the to-do is not in the trip or the email is not a member
// of it (0 rows), the outcome CHECK, and ON CONFLICT DO NOTHING on the primary key (0 rows).
func (s *fakeStore) insertReminderLocked(arg db.InsertTodoReminderIfMemberParams) (int64, undo, error) {
	if s.failTodoStore != nil {
		return 0, nil, s.failTodoStore
	}
	if arg.Outcome != "sent" && arg.Outcome != "failed" {
		return 0, nil, todoCheckViolation("todo_reminders_outcome_check")
	}
	if s.todoFKViolationLocked(arg.TodoID, arg.TripID, "") != nil || !s.isTripMemberLocked(arg.TripID, arg.Email) {
		return 0, nil, nil
	}
	for _, r := range s.todoReminders {
		if r.TodoID == arg.TodoID && r.Email == arg.Email && r.LocalDate.Time.Equal(arg.LocalDate.Time) {
			return 0, nil, nil
		}
	}
	row := db.TodoReminder{TodoID: arg.TodoID, TripID: arg.TripID, Email: arg.Email, LocalDate: arg.LocalDate, Outcome: arg.Outcome, At: arg.At}
	s.todoReminders = append(s.todoReminders, row)
	return 1, func() {
		s.removeRemindersLocked(func(x db.TodoReminder) bool {
			return x.TodoID == row.TodoID && x.Email == row.Email && x.LocalDate.Time.Equal(row.LocalDate.Time)
		})
	}, nil
}

// removeRemindersLocked removes the reminder rows matching drop and returns them.
func (s *fakeStore) removeRemindersLocked(drop func(db.TodoReminder) bool) []db.TodoReminder {
	var gone []db.TodoReminder
	kept := s.todoReminders[:0:0]
	for _, r := range s.todoReminders {
		if drop(r) {
			gone = append(gone, r)
		} else {
			kept = append(kept, r)
		}
	}
	s.todoReminders = kept
	return gone
}

func (s *fakeStore) DeleteMemberReminders(_ context.Context, arg db.DeleteMemberRemindersParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteMemberRemindersLocked(arg)
	return n, err
}

func (s *fakeStore) deleteMemberRemindersLocked(arg db.DeleteMemberRemindersParams) (int64, undo, error) {
	if s.failTodoStore != nil {
		return 0, nil, s.failTodoStore
	}
	email := strings.ToLower(arg.Email)
	gone := s.removeRemindersLocked(func(x db.TodoReminder) bool { return x.TripID == arg.TripID && x.Email == email })
	return int64(len(gone)), func() { s.todoReminders = append(s.todoReminders, gone...) }, nil
}

// ---- cascades ------------------------------------------------------------------------------------------------------------

// cascadeTodoReminderRowsLocked removes the snooze and reminder rows whose (trip, to-do) match, as the foreign keys do.
func (s *fakeStore) cascadeTodoReminderRowsLocked(match func(tripID, todoID int64) bool) undo {
	goneSnoozes := s.removeSnoozesLocked(func(x db.TodoSnooze) bool { return match(x.TripID, x.TodoID) })
	goneReminders := s.removeRemindersLocked(func(x db.TodoReminder) bool { return match(x.TripID, x.TodoID) })
	return func() {
		s.todoSnoozes = append(s.todoSnoozes, goneSnoozes...)
		s.todoReminders = append(s.todoReminders, goneReminders...)
	}
}

// ---- scan and send reads -------------------------------------------------------------------------------------------------

// reachableLocked is the destinations rule: a notifs_users row, or at least one non-stale destination.
func (s *fakeStore) reachableLocked(email string) (hasNtfy, hasDestination bool) {
	_, hasNtfy = s.ntfyUsers[email]
	for _, d := range s.dests {
		if d.email == email && !d.stale {
			hasDestination = true
		}
	}
	return hasNtfy, hasDestination
}

// reminderFactsLocked builds the candidate row of one (to-do, current assignee) pair, or false when the person cannot be
// reminded: the to-do is done, the trip is unknown, the person is no member, or the trip is not readable by them.
func (s *fakeStore) reminderFactsLocked(t db.Todo, email string) (db.GetReminderFactsRow, bool) {
	if t.Done {
		return db.GetReminderFactsRow{}, false
	}
	var trip *db.Trip
	for i := range s.trips {
		if s.trips[i].ID == t.TripID {
			trip = &s.trips[i]
		}
	}
	role, member := "", false
	for _, m := range s.tripMembers {
		if m.TripID == t.TripID && m.Email == email {
			role, member = m.Role, true
		}
	}
	if trip == nil || !member || !(trip.Status == "active" || (trip.Status == "draft" && role == "owner")) {
		return db.GetReminderFactsRow{}, false
	}
	row := db.GetReminderFactsRow{TodoID: t.ID, TripID: t.TripID, TripName: trip.Name, Email: email, Title: t.Title,
		StartDate: t.StartDate, DueDate: t.DueDate, Cadence: t.Cadence, CadenceDays: t.CadenceDays, TripEnd: trip.EndDate,
		TimeZone: "America/Los_Angeles", SendHour: 7}
	if ps, ok := s.personSettings[email]; ok {
		row.TimeZone, row.SendHour = ps.TimeZone, ps.SendHour
	}
	if t.ItemID.Valid {
		for _, it := range s.items {
			if it.ID == t.ItemID.Int64 && it.TripID == t.TripID {
				row.LinkStart = it.StartDate
			}
		}
	}
	if i := s.snoozeIndexLocked(t.ID, email); i >= 0 {
		row.SnoozeUntil = s.todoSnoozes[i].Until
	}
	for _, r := range s.todoReminders {
		if r.TodoID == t.ID && r.Email == email && (!row.LastReminded.Valid || r.LocalDate.Time.After(row.LastReminded.Time)) {
			row.LastReminded = r.LocalDate
		}
	}
	row.HasNtfy, row.HasDestination = s.reachableLocked(email)
	return row, true
}

func (s *fakeStore) ListReminderCandidates(_ context.Context) ([]db.ListReminderCandidatesRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTodoStore != nil {
		return nil, s.failTodoStore
	}
	out := []db.ListReminderCandidatesRow{}
	for _, t := range s.todos {
		for _, a := range s.todoAssignees {
			if a.TodoID != t.ID || a.TripID != t.TripID {
				continue
			}
			if r, ok := s.reminderFactsLocked(t, a.Email); ok {
				out = append(out, db.ListReminderCandidatesRow(r))
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].TodoID != out[j].TodoID {
			return out[i].TodoID < out[j].TodoID
		}
		return out[i].Email < out[j].Email
	})
	return out, nil
}

func (s *fakeStore) GetReminderFacts(_ context.Context, arg db.GetReminderFactsParams) (db.GetReminderFactsRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTodoStore != nil {
		return db.GetReminderFactsRow{}, s.failTodoStore
	}
	for _, t := range s.todos {
		if t.ID != arg.TodoID {
			continue
		}
		for _, a := range s.todoAssignees {
			if a.TodoID != t.ID || a.TripID != t.TripID || a.Email != arg.Email {
				continue
			}
			if r, ok := s.reminderFactsLocked(t, a.Email); ok {
				return r, nil
			}
		}
	}
	return db.GetReminderFactsRow{}, pgx.ErrNoRows
}

func (s *fakeStore) ListMemberReachability(_ context.Context, tripID int64) ([]db.ListMemberReachabilityRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTodoStore != nil {
		return nil, s.failTodoStore
	}
	if s.failReachStore != nil {
		return nil, s.failReachStore
	}
	out := []db.ListMemberReachabilityRow{}
	for _, m := range s.tripMembers {
		if m.TripID == tripID {
			ntfy, dest := s.reachableLocked(m.Email)
			out = append(out, db.ListMemberReachabilityRow{Email: m.Email, Reachable: ntfy || dest})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Email < out[j].Email })
	return out, nil
}

// ---- compare-and-set destination writes ----------------------------------------------------------------------------------

func (s *fakeStore) SetDestinationStaleIfNotifs(_ context.Context, arg db.SetDestinationStaleIfNotifsParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _ := s.setStaleIfNotifsLocked(arg)
	return n, nil
}

func (s *fakeStore) setStaleIfNotifsLocked(arg db.SetDestinationStaleIfNotifsParams) (int64, undo) {
	for _, d := range s.dests {
		if d.id == arg.DestinationID && d.email == arg.Email && d.notifsID == arg.NotifsID {
			return s.setStaleLocked(db.SetOwnDestinationStaleParams{Stale: arg.Stale, DestinationID: arg.DestinationID, Email: arg.Email})
		}
	}
	return 0, nil
}

func (s *fakeStore) DeleteDestinationIfNotifs(_ context.Context, arg db.DeleteDestinationIfNotifsParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _ := s.deleteDestIfNotifsLocked(arg)
	return n, nil
}

func (s *fakeStore) deleteDestIfNotifsLocked(arg db.DeleteDestinationIfNotifsParams) (int64, undo) {
	for _, d := range s.dests {
		if d.id == arg.DestinationID && d.email == arg.Email && d.notifsID == arg.NotifsID {
			return s.deleteDestLocked(db.DeleteOwnDestinationParams{DestinationID: arg.DestinationID, Email: arg.Email})
		}
	}
	return 0, nil
}

// ---- test accessors ------------------------------------------------------------------------------------------------------

// snoozeRows returns a copy of the stored snooze rows, ordered by to-do id then email.
func (s *fakeStore) snoozeRows() []db.TodoSnooze {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]db.TodoSnooze{}, s.todoSnoozes...)
	sort.Slice(out, func(i, j int) bool {
		if out[i].TodoID != out[j].TodoID {
			return out[i].TodoID < out[j].TodoID
		}
		return out[i].Email < out[j].Email
	})
	return out
}

// reminderRows returns a copy of the stored reminder rows, ordered by to-do id, email, then date.
func (s *fakeStore) reminderRows() []db.TodoReminder {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := append([]db.TodoReminder{}, s.todoReminders...)
	sort.Slice(out, func(i, j int) bool {
		if out[i].TodoID != out[j].TodoID {
			return out[i].TodoID < out[j].TodoID
		}
		if out[i].Email != out[j].Email {
			return out[i].Email < out[j].Email
		}
		return out[i].LocalDate.Time.Before(out[j].LocalDate.Time)
	})
	return out
}

// insertDestForTest stores a non-stale Discord destination of the person with the given notifs id and returns its id.
func (s *fakeStore) insertDestForTest(email string, notifsID int64) int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	row, _ := s.insertDestLocked(db.InsertDestinationParams{Email: email, NotifsID: notifsID, Kind: "discord", Label: "L", Hint: "h"})
	return row.ID
}

// seedSnooze stores a snooze row as given.
func (s *fakeStore) seedSnooze(row db.TodoSnooze) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !row.UpdatedAt.Valid {
		row.UpdatedAt = now()
	}
	s.todoSnoozes = append(s.todoSnoozes, row)
}

// seedReminder stores a reminder row as given.
func (s *fakeStore) seedReminder(row db.TodoReminder) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if row.Outcome == "" {
		row.Outcome = "sent"
	}
	if !row.At.Valid {
		row.At = now()
	}
	s.todoReminders = append(s.todoReminders, row)
}

// ---- transaction view: every write records its undo ---------------------------------------------------------------------

func (t *txStore) UpsertOwnSnooze(_ context.Context, arg db.UpsertOwnSnoozeParams) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	u, err := t.upsertSnoozeLocked(arg)
	t.record(u)
	return err
}

func (t *txStore) DeleteOwnSnooze(_ context.Context, arg db.DeleteOwnSnoozeParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteOwnSnoozeLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) DeleteUnassignedSnoozes(_ context.Context, arg db.DeleteUnassignedSnoozesParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteUnassignedSnoozesLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) DeleteMemberSnoozes(_ context.Context, arg db.DeleteMemberSnoozesParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteMemberSnoozesLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) InsertTodoReminderIfMember(_ context.Context, arg db.InsertTodoReminderIfMemberParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.insertReminderLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) DeleteMemberReminders(_ context.Context, arg db.DeleteMemberRemindersParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteMemberRemindersLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) SetDestinationStaleIfNotifs(_ context.Context, arg db.SetDestinationStaleIfNotifsParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u := t.setStaleIfNotifsLocked(arg)
	t.record(u)
	return n, nil
}

func (t *txStore) DeleteDestinationIfNotifs(_ context.Context, arg db.DeleteDestinationIfNotifsParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u := t.deleteDestIfNotifsLocked(arg)
	t.record(u)
	return n, nil
}
