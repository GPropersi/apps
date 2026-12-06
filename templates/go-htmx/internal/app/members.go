package app

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/a-h/templ"

	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/db"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/app/views"
	"github.com/gpropersi/apps/apps/tmplgohtmx/internal/platform"
)

const (
	maxMemberSuggestions = 8
	memberQueryMin       = 2
	memberQueryMax       = 64
)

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

// handleSearchMembers answers GET /members?q=: <option value="email"> items for the members whose email starts with q
// (the viewer excluded). It has no alert region, so its 429 and 500 are empty fragments without HX-Retarget; an app
// that adds a picker handles them.
func (s *Server) handleSearchMembers(w http.ResponseWriter, r *http.Request) {
	viewer, ok := s.memberViewer(r)
	if !ok {
		plain(w, http.StatusUnauthorized, "unauthenticated") // unreachable behind Auth; fail closed anyway
		return
	}
	if retry, allowed := s.memberLimit().Allow(viewer); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(platform.RetryAfterSeconds(retry)))
		s.writeFragment(w, r, http.StatusTooManyRequests, "", templ.NopComponent)
		return
	}
	members := []string{}
	if prefix, valid := normalizeMemberPrefix(r.URL.Query().Get("q")); valid {
		rows, err := s.Store.SearchMembers(r.Context(), db.SearchMembersParams{
			Prefix: prefix, Upper: prefixUpper(prefix), ViewerEmail: viewer, MaxRows: maxMemberSuggestions,
		})
		if err != nil {
			s.Logger.Error("search members failed", "class", errClass(err))
			s.writeFragment(w, r, http.StatusInternalServerError, "", templ.NopComponent)
			return
		}
		if rows != nil {
			members = rows
		}
	}
	s.fragment(w, r, views.MemberOptions(members))
}
