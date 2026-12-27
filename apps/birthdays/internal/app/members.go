package app

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

const (
	maxMemberSuggestions = 8
	memberQueryMin       = 2
	memberQueryMax       = 64
	memberSearchLimit    = 60
	memberSearchWindow   = time.Minute
)

// memberLimit is the per-viewer search limiter, created on first use with a late-bound clock. It is independent of
// the test-send limiter and its once.
func (s *Server) memberLimit() *platform.WindowLimiter {
	s.memberLimiterOnce.Do(func() {
		s.memberLimiter = platform.NewWindowLimiter(memberSearchLimit, memberSearchWindow, func() time.Time { return s.now() })
	})
	return s.memberLimiter
}

// normalizeMemberPrefix trims and lower-cases q. ok is false when it is shorter than memberQueryMin, longer than
// memberQueryMax, or holds a byte outside printable ASCII 0x21-0x7e.
func normalizeMemberPrefix(q string) (string, bool) {
	p := strings.TrimSpace(q)
	if len(p) < memberQueryMin || len(p) > memberQueryMax {
		return "", false
	}
	for i := 0; i < len(p); i++ { // check the raw bytes before lowercasing, so no non-ASCII rune folds into ASCII
		if p[i] < 0x21 || p[i] > 0x7e {
			return "", false
		}
	}
	return strings.ToLower(p), true
}

// prefixUpper is the exclusive upper bound of the prefix range: the prefix with its last byte incremented. The prefix is
// non-empty printable ASCII, so the increment never overflows (0x7e becomes 0x7f).
func prefixUpper(prefix string) string {
	b := []byte(prefix)
	b[len(b)-1]++
	return string(b)
}

// handleSearchRecipients suggests signed-in users by email prefix for the recipient picker (not tied to one date; only
// the viewer is excluded). Order: auth, owns-at-least-one-date (404, unthrottled), limiter (shared with the member
// search, not with send), then q validation (an invalid q answers [] with no query but still spent a unit).
func (s *Server) handleSearchRecipients(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	owned, err := s.Store.CountOwnedBirthdays(r.Context(), v.user.ID)
	if err != nil {
		s.internal(w, r, "count owned", err)
		return
	}
	if owned == 0 {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if retry, allowed := s.memberLimit().Allow(v.email); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(platform.RetryAfterSeconds(retry)))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	members := []string{}
	if prefix, valid := normalizeMemberPrefix(r.URL.Query().Get("q")); valid {
		rows, err := s.Store.SearchRecipientsByEmailPrefix(r.Context(), db.SearchRecipientsByEmailPrefixParams{
			Prefix: prefix, Upper: prefixUpper(prefix), ViewerID: v.user.ID, MaxRows: maxMemberSuggestions,
		})
		if err != nil {
			s.Logger.Error("search recipients failed", "class", fmt.Sprintf("%T", err))
			writeError(w, http.StatusInternalServerError, "internal")
			return
		}
		if rows != nil {
			members = rows
		}
	}
	writeJSON(w, http.StatusOK, map[string][]string{"members": members})
}

// handleSearchMembers suggests signed-in users by email prefix for the owner composing a share. Order: auth,
// ownership (the lookup is unthrottled), limiter, then q validation.
func (s *Server) handleSearchMembers(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, err := strconv.ParseInt(r.URL.Query().Get("birthday"), 10, 64)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if _, ok := s.ownedBirthday(w, r, v, id); !ok {
		return
	}
	if retry, allowed := s.memberLimit().Allow(v.email); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(platform.RetryAfterSeconds(retry)))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	members := []string{}
	if prefix, valid := normalizeMemberPrefix(r.URL.Query().Get("q")); valid {
		rows, err := s.Store.SearchUsersByEmailPrefix(r.Context(), db.SearchUsersByEmailPrefixParams{
			Prefix: prefix, Upper: prefixUpper(prefix), ViewerID: v.user.ID, BirthdayID: id, MaxRows: maxMemberSuggestions,
		})
		if err != nil {
			// The raw error can carry the term or an email, so only its type is logged.
			s.Logger.Error("search members failed", "class", fmt.Sprintf("%T", err))
			writeError(w, http.StatusInternalServerError, "internal")
			return
		}
		if rows != nil {
			members = rows
		}
	}
	writeJSON(w, http.StatusOK, map[string][]string{"members": members})
}
