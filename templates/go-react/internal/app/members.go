package app

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gpropersi/apps/apps/tmplgoreact/internal/app/db"
	"github.com/gpropersi/apps/apps/tmplgoreact/internal/platform"
)

const (
	maxMemberSuggestions = 8
	memberQueryMin       = 2
	memberQueryMax       = 64
	memberSearchLimit    = 60
	memberSearchWindow   = time.Minute
	recordMemberTimeout  = 5 * time.Second
)

// memberViewer is the viewer identity in the form the members table and the limiter use: trimmed and lower-cased. ok is
// false when there is no identity.
func (s *Server) memberViewer(r *http.Request) (string, bool) {
	email, ok := s.EmailOf(r)
	email = strings.ToLower(strings.TrimSpace(email))
	if !ok || email == "" {
		return "", false
	}
	return email, true
}

// recordMember records the viewer in the members table on every authenticated request (idempotent). A store error is
// logged without the email and never fails the request.
func (s *Server) recordMember(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if email, ok := s.memberViewer(r); ok {
			ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), recordMemberTimeout)
			if err := s.Store.RecordMember(ctx, email); err != nil {
				s.Logger.Error("record member failed", "class", errClass(err))
			}
			cancel()
		}
		next.ServeHTTP(w, r)
	})
}

// memberLimit is the per-viewer search limiter, created on first use with a late-bound clock.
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

func (s *Server) handleSearchMembers(w http.ResponseWriter, r *http.Request) {
	viewer, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	if retry, allowed := s.memberLimit().Allow(viewer); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(platform.RetryAfterSeconds(retry)))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	members := []string{}
	prefix, valid := normalizeMemberPrefix(r.URL.Query().Get("q"))
	if valid {
		rows, err := s.Store.SearchMembers(r.Context(), db.SearchMembersParams{
			Prefix: prefix, Upper: prefixUpper(prefix), ViewerEmail: viewer, MaxRows: maxMemberSuggestions,
		})
		if err != nil {
			s.Logger.Error("search members failed", "class", errClass(err))
			writeError(w, http.StatusInternalServerError, "internal")
			return
		}
		if rows != nil {
			members = rows
		}
	}
	writeJSON(w, http.StatusOK, map[string][]string{"members": members})
}
