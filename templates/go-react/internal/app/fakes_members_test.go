package app

import (
	"context"
	"sort"

	"github.com/gpropersi/apps/apps/tmplgoreact/internal/app/db"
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
