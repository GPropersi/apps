package app

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
	"github.com/gpropersi/apps/apps/done/internal/platform"
)

// memberFields is the allowed body key of the add route.
var memberFields = []string{"email"}

// memberJSON is one person on an item: pending is true when the email has no members row (never opened Done).
type memberJSON struct {
	Email   string `json:"email"`
	Pending bool   `json:"pending"`
}

// membersAnswer is the member list answer: members is always an array, never null.
type membersAnswer struct {
	Members []memberJSON `json:"members"`
}

func membersFromRows(rows []db.ListItemMembersRow) membersAnswer {
	out := membersAnswer{Members: make([]memberJSON, 0, len(rows))}
	for _, r := range rows {
		out.Members = append(out.Members, memberJSON{Email: r.Email, Pending: r.Pending})
	}
	return out
}

// normalizeMemberEmail trims and lower-cases e, then accepts 1..254 bytes of printable ASCII (0x21-0x7e) with exactly
// one @, a non-empty local part and a domain holding a dot that is neither its first nor its last byte. The bytes are
// checked after trimming, so no space, control or non-ASCII rune can reach the database.
func normalizeMemberEmail(e string) (string, bool) {
	p := strings.TrimSpace(e)
	if len(p) < 1 || len(p) > 254 {
		return "", false
	}
	for i := 0; i < len(p); i++ { // raw bytes before lowercasing, so no non-ASCII rune folds into ASCII
		if p[i] < 0x21 || p[i] > 0x7e {
			return "", false
		}
	}
	p = strings.ToLower(p)
	if strings.Count(p, "@") != 1 {
		return "", false
	}
	local, domain, _ := strings.Cut(p, "@")
	if local == "" || !strings.Contains(domain, ".") || domain[0] == '.' || domain[len(domain)-1] == '.' {
		return "", false
	}
	return p, true
}

// addOutcome is the typed result of an add.
type addOutcome int

const (
	memberAdded        addOutcome = iota + 1 // a new membership row was written
	memberAlready                            // the target was already a member; nothing was written
	memberNotFound                           // a missing item or a viewer who is not a member
	memberLimit                              // the item is at maxMembersPerItem
	memberTooManyItems                       // the target is at maxItemsPerPerson
)

// addMember adds email to the item in one transaction: item lock first, then the membership checks, so two adds racing
// at the cap serialize on the item row. It returns the re-read member list for the viewer.
func addMember(ctx context.Context, tx Transactor, viewer string, itemID int64, email string) (addOutcome, []db.ListItemMembersRow, error) {
	var (
		outcome addOutcome
		rows    []db.ListItemMembersRow
	)
	err := tx.InTx(ctx, func(q db.Querier) error {
		if err := lockItemForMember(ctx, q, itemID, viewer); err != nil {
			if errors.Is(err, errItemNotFound) {
				outcome = memberNotFound
				return nil
			}
			return err
		}
		already, err := q.IsItemMember(ctx, db.IsItemMemberParams{ItemID: itemID, Email: email})
		if err != nil {
			return err
		}
		if !already {
			n, err := q.CountItemMembers(ctx, itemID)
			if err != nil {
				return err
			}
			if n >= maxMembersPerItem {
				outcome = memberLimit
				return nil
			}
			held, err := q.CountViewerItems(ctx, email)
			if err != nil {
				return err
			}
			if held >= maxItemsPerPerson {
				outcome = memberTooManyItems
				return nil
			}
			if err := q.InsertItemMember(ctx, db.InsertItemMemberParams{ItemID: itemID, Email: email}); err != nil {
				return err
			}
			outcome = memberAdded
		} else {
			outcome = memberAlready
		}
		rows, err = q.ListItemMembers(ctx, db.ListItemMembersParams{ItemID: itemID, ViewerEmail: viewer})
		return err
	})
	return outcome, rows, err
}

func (s *Server) handleListItemMembers(w http.ResponseWriter, r *http.Request) {
	viewer, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	id, ok := pathItemID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	rows, err := s.Store.ListItemMembers(r.Context(), db.ListItemMembersParams{ItemID: id, ViewerEmail: viewer})
	if err != nil {
		s.Logger.Error("list item members failed", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	if len(rows) == 0 { // a missing item and a non-member look the same
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	writeJSON(w, http.StatusOK, membersFromRows(rows))
}

func (s *Server) handleAddItemMember(w http.ResponseWriter, r *http.Request) {
	viewer, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	// Every attempt spends budget, valid or not, so the limit bounds (does not prevent) probing of which emails have
	// signed in: the 201 response still shows pending.
	if retry, allowed := s.memberLimit().Allow(viewer); !allowed {
		w.Header().Set("Retry-After", strconv.Itoa(platform.RetryAfterSeconds(retry)))
		writeError(w, http.StatusTooManyRequests, "rate_limited")
		return
	}
	id, ok := pathItemID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	o, be := decodeObject(r, memberFields...)
	if be != nil {
		be.write(w)
		return
	}
	var raw string
	if o.value("email", false, &raw) != valueSet {
		writeInvalid(w, "email")
		return
	}
	email, ok := normalizeMemberEmail(raw)
	if !ok {
		writeInvalid(w, "email")
		return
	}
	outcome, rows, err := addMember(r.Context(), s.Tx, viewer, id, email)
	if err != nil {
		status, code := classifyDBError(err)
		s.Logger.Error("add member failed", "err_class", errClass(err), "status", status)
		if status == http.StatusBadRequest {
			writeInvalid(w, "email")
			return
		}
		writeError(w, status, code)
		return
	}
	switch outcome {
	case memberAdded:
		writeJSON(w, http.StatusCreated, membersFromRows(rows))
	case memberAlready:
		writeJSON(w, http.StatusOK, membersFromRows(rows))
	case memberLimit:
		writeError(w, http.StatusConflict, "member_limit")
	case memberTooManyItems:
		writeError(w, http.StatusConflict, "member_too_many_items")
	default: // memberNotFound, and anything unexpected: fail closed
		writeError(w, http.StatusNotFound, "not_found")
	}
}
