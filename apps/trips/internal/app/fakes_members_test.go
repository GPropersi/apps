package app

import (
	"context"
	"sort"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

func (s *fakeStore) RecordMember(_ context.Context, email string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.recordMemberCalls++
	if s.failRecordMember != nil {
		return s.failRecordMember
	}
	s.members[email] = true
	return nil
}

// SearchMembers mirrors the SQL: a byte-order prefix range, the viewer excluded, sorted in byte order (COLLATE "C"),
// capped at MaxRows.
func (s *fakeStore) SearchMembers(_ context.Context, arg db.SearchMembersParams) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.searchMemberCalls++
	if s.failSearchMembers != nil {
		return nil, s.failSearchMembers
	}
	var out []string
	for email := range s.members {
		if email >= arg.Prefix && email < arg.Upper && email != arg.ViewerEmail {
			out = append(out, email)
		}
	}
	sort.Strings(out)
	if int32(len(out)) > arg.MaxRows {
		out = out[:arg.MaxRows]
	}
	return out, nil
}

// ---- trip member queries (the ...Locked + undo pattern; the txStore overrides below record the undo) -----------------

// ListTripMembers mirrors the SQL order: the owner first, then everyone else by email in byte order.
func (s *fakeStore) ListTripMembers(_ context.Context, tripID int64) ([]db.ListTripMembersRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failTripStore != nil {
		return nil, s.failTripStore
	}
	if s.failListTripMembers != nil {
		return nil, s.failListTripMembers
	}
	out := []db.ListTripMembersRow{}
	for _, m := range s.tripMembers {
		if m.TripID == tripID {
			out = append(out, db.ListTripMembersRow{Email: m.Email, Role: m.Role, Name: s.personSettings[m.Email].DisplayName})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		oi, oj := out[i].Role != "owner", out[j].Role != "owner"
		if oi != oj {
			return !oi
		}
		return out[i].Email < out[j].Email
	})
	return out, nil
}

func (s *fakeStore) UpdateTripMemberRole(_ context.Context, arg db.UpdateTripMemberRoleParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.updateTripMemberRoleLocked(arg)
	return n, err
}

// updateTripMemberRoleLocked mirrors the owner guard: the owner row is never updated.
func (s *fakeStore) updateTripMemberRoleLocked(arg db.UpdateTripMemberRoleParams) (int64, undo, error) {
	if s.failTripStore != nil {
		return 0, nil, s.failTripStore
	}
	if s.failUpdateTripMember != nil {
		return 0, nil, s.failUpdateTripMember
	}
	for i, m := range s.tripMembers {
		if m.TripID != arg.TripID || m.Email != arg.Email || m.Role == "owner" {
			continue
		}
		prev := m.Role
		s.tripMembers[i].Role = arg.Role
		return 1, func() {
			for j := range s.tripMembers {
				if s.tripMembers[j].TripID == arg.TripID && s.tripMembers[j].Email == arg.Email {
					s.tripMembers[j].Role = prev
				}
			}
		}, nil
	}
	return 0, nil, nil
}

func (s *fakeStore) DeleteTripMember(_ context.Context, arg db.DeleteTripMemberParams) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n, _, err := s.deleteTripMemberLocked(arg)
	return n, err
}

// deleteTripMemberLocked mirrors the owner guard: the owner row is never deleted. A deleted row arms failListAfterDelete.
func (s *fakeStore) deleteTripMemberLocked(arg db.DeleteTripMemberParams) (int64, undo, error) {
	if s.failTripStore != nil {
		return 0, nil, s.failTripStore
	}
	for _, m := range s.tripMembers {
		if m.TripID != arg.TripID || m.Email != arg.Email || m.Role == "owner" {
			continue
		}
		s.removeTripMemberLocked(m.TripID, m.Email)
		armed := s.failListAfterDelete != nil
		if armed {
			s.failListTripMembers = s.failListAfterDelete
		}
		return 1, func() {
			s.tripMembers = append(s.tripMembers, m)
			if armed {
				s.failListTripMembers = nil
			}
		}, nil
	}
	return 0, nil, nil
}

func (t *txStore) UpdateTripMemberRole(_ context.Context, arg db.UpdateTripMemberRoleParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.updateTripMemberRoleLocked(arg)
	t.record(u)
	return n, err
}

func (t *txStore) DeleteTripMember(_ context.Context, arg db.DeleteTripMemberParams) (int64, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	n, u, err := t.deleteTripMemberLocked(arg)
	t.record(u)
	return n, err
}

// memberRows returns the stored member emails, sorted.
func (s *fakeStore) memberRows() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]string, 0, len(s.members))
	for email := range s.members {
		out = append(out, email)
	}
	sort.Strings(out)
	return out
}

// searchCalls is the number of SearchMembers calls so far.
func (s *fakeStore) searchCalls() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.searchMemberCalls
}

// seedMembers adds member rows directly.
func (s *fakeStore) seedMembers(emails ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, e := range emails {
		s.members[e] = true
	}
}
