package app

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"regexp"
	"strings"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

const (
	maxTripMembers   = 30 // people on one trip, the owner included
	maxMemberEmailSz = 254
)

var (
	errDraftNotShareable = errors.New("draft not shareable")
	errAlreadyMember     = errors.New("already member")
	errTooManyMembers    = errors.New("too many members")
	errMemberNotFound    = errors.New("member not found")
	errOwnerFixed        = errors.New("owner fixed")
)

// memberEmailRE is the same shape rule Dates' shareEmail uses.
var memberEmailRE = regexp.MustCompile(`^[^@\s]+@[^@\s]+\.[^@\s]+$`)

// memberRequest is the raw decoded body; a nil field means the key was absent. The service decodes and validates the
// fields only after authorize, so a stranger or viewer sending {"email":5} still gets 404/403, never 400.
type memberRequest struct {
	Email json.RawMessage `json:"email"`
	Role  json.RawMessage `json:"role"`
}

type memberOut struct {
	Email string `json:"email"`
	Role  string `json:"role"`
	// Name is the display name as typed, else the email's local part (the markName rule).
	Name string `json:"name"`
	// Reminders is "ok" or "none", set only on the trip view by the reminder decoration (owner and editor actors, never the
	// actor's own entry); member write answers never carry it.
	Reminders string `json:"reminders,omitempty"`
}

// memberService is the only path to a trip's member writes: owner only, each method one transaction that returns the full
// sorted list.
//
// Member writes never change trips.version. This is a stated exception to the master's versioned-write rule: only the
// owner writes members, every write serialises on the locked trip row (authorize with lock=true), and a repeat is refused
// (already_member, member_not_found) rather than applied twice; only a same-role re-role is a no-op. So there is nothing
// for a version to protect.
type memberService struct {
	store db.Querier
	tx    Transactor
	log   *slog.Logger
}

func newMemberService(store db.Querier, tx Transactor, log *slog.Logger) *memberService {
	return &memberService{store: store, tx: tx, log: log}
}

func (s *memberService) logger() *slog.Logger {
	if s.log == nil {
		return slog.Default()
	}
	return s.log
}

// normalizeShareEmail trims, lower-cases and validates an email: at most 254 bytes, the shared pattern, printable ASCII
// only (no NUL, no lower() mismatches).
func normalizeShareEmail(raw string) (string, bool) {
	e := strings.ToLower(strings.TrimSpace(raw))
	if len(e) > maxMemberEmailSz || !memberEmailRE.MatchString(e) {
		return "", false
	}
	for i := 0; i < len(e); i++ {
		if e[i] < 0x21 || e[i] > 0x7e {
			return "", false
		}
	}
	return e, true
}

func emailField(raw json.RawMessage) (string, error) {
	s, ok := rawString(raw)
	if !ok {
		return "", &validationError{code: "invalid_email"}
	}
	e, ok := normalizeShareEmail(s)
	if !ok {
		return "", &validationError{code: "invalid_email"}
	}
	return e, nil
}

// roleField decodes a role: only viewer and editor are accepted (so owner is refused). An absent or empty role is
// returned as "" with no error so Add can default it; every other non-string or unknown value is invalid_role.
func roleField(raw json.RawMessage) (role, error) {
	if raw == nil {
		return "", nil
	}
	s, ok := rawString(raw)
	if !ok {
		return "", &validationError{code: "invalid_role"}
	}
	switch r := role(s); r {
	case "", roleViewer, roleEditor:
		return r, nil
	}
	return "", &validationError{code: "invalid_role"}
}

func listMembers(ctx context.Context, q db.Querier, tripID int64) ([]memberOut, error) {
	rows, err := q.ListTripMembers(ctx, tripID)
	if err != nil {
		return nil, err
	}
	out := make([]memberOut, 0, len(rows))
	for _, r := range rows {
		out = append(out, memberOut{Email: r.Email, Role: r.Role, Name: markName(r.Name, r.Email)})
	}
	return out, nil
}

// deleteMemberData removes the data a member leaves behind when removed from a trip, inside the removal's transaction.
// Ideas and their conversion records stay but lose the author's email (shown as "former member"); the person's marks
// ("I'm in") are deleted; their to-do assignments, snoozes and reminder history are dropped. Tick history
// (todos.done_by and todo_ticks) and suggestions are kept and shown as "former member".
func deleteMemberData(ctx context.Context, q db.Querier, tripID int64, email string) error {
	if _, err := q.ClearIdeaAuthor(ctx, db.ClearIdeaAuthorParams{TripID: tripID, Email: email}); err != nil {
		return err
	}
	if _, err := q.DeleteMemberMarks(ctx, db.DeleteMemberMarksParams{TripID: tripID, Email: email}); err != nil {
		return err
	}
	if _, err := q.DeleteMemberAssignees(ctx, db.DeleteMemberAssigneesParams{TripID: tripID, Email: email}); err != nil {
		return err
	}
	if _, err := q.DeleteMemberSnoozes(ctx, db.DeleteMemberSnoozesParams{TripID: tripID, Email: email}); err != nil {
		return err
	}
	_, err := q.DeleteMemberReminders(ctx, db.DeleteMemberRemindersParams{TripID: tripID, Email: email})
	return err
}

// Add shares the trip with a person. Order after authorize: invalid_email, invalid_role, self_share, then
// draft_not_shareable, already_member, too_many_members.
func (s *memberService) Add(ctx context.Context, actor string, tripID int64, req memberRequest) ([]memberOut, error) {
	var out []memberOut
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		acc, err := authorize(ctx, q, actor, tripID, actManageMembers, true)
		if err != nil {
			return err
		}
		email, err := emailField(req.Email)
		if err != nil {
			return err
		}
		r, err := roleField(req.Role)
		if err != nil {
			return err
		}
		if r == "" {
			r = roleViewer
		}
		if strings.EqualFold(email, actor) {
			return &validationError{code: "self_share"}
		}
		if acc.trip.Status != statusActive {
			return errDraftNotShareable
		}
		rows, err := q.ListTripMembers(ctx, tripID)
		if err != nil {
			return err
		}
		for _, m := range rows {
			if m.Email == email {
				return errAlreadyMember
			}
		}
		if len(rows) >= maxTripMembers {
			return errTooManyMembers
		}
		if err := q.InsertTripMember(ctx, db.InsertTripMemberParams{TripID: tripID, Email: email, Role: string(r)}); err != nil {
			return err
		}
		out, err = listMembers(ctx, q, tripID)
		if err != nil {
			return err
		}
		s.logger().Info("member added", "trip_id", tripID, "role", string(r), "members", len(out))
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// SetRole changes a member's role. The role must be explicit (viewer or editor). Targeting the owner's row, the actor's
// own included, is owner_fixed.
func (s *memberService) SetRole(ctx context.Context, actor string, tripID int64, req memberRequest) ([]memberOut, error) {
	var out []memberOut
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		if _, err := authorize(ctx, q, actor, tripID, actManageMembers, true); err != nil {
			return err
		}
		email, err := emailField(req.Email)
		if err != nil {
			return err
		}
		r, err := roleField(req.Role)
		if err != nil {
			return err
		}
		if r == "" { // absent or empty: SetRole needs an explicit role
			return &validationError{code: "invalid_role"}
		}
		target, err := findMember(ctx, q, tripID, email)
		if err != nil {
			return err
		}
		if target.Role == string(r) {
			out, err = listMembers(ctx, q, tripID)
			return err
		}
		n, err := q.UpdateTripMemberRole(ctx, db.UpdateTripMemberRoleParams{TripID: tripID, Email: email, Role: string(r)})
		if err != nil {
			return err
		}
		if n == 0 {
			return errMemberNotFound
		}
		out, err = listMembers(ctx, q, tripID)
		if err != nil {
			return err
		}
		s.logger().Info("member role changed", "trip_id", tripID, "role", string(r), "members", len(out))
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// Remove takes a person off the trip: the member row and, in the same transaction, deleteMemberData.
func (s *memberService) Remove(ctx context.Context, actor string, tripID int64, email string) ([]memberOut, error) {
	var out []memberOut
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		if _, err := authorize(ctx, q, actor, tripID, actManageMembers, true); err != nil {
			return err
		}
		e, ok := normalizeShareEmail(email)
		if !ok {
			return &validationError{code: "invalid_email"}
		}
		target, err := findMember(ctx, q, tripID, e)
		if err != nil {
			return err
		}
		n, err := q.DeleteTripMember(ctx, db.DeleteTripMemberParams{TripID: tripID, Email: e})
		if err != nil {
			return err
		}
		if n == 0 {
			return errMemberNotFound
		}
		if err := deleteMemberData(ctx, q, tripID, e); err != nil {
			return err
		}
		out, err = listMembers(ctx, q, tripID)
		if err != nil {
			return err
		}
		s.logger().Info("member removed", "trip_id", tripID, "role", target.Role, "members", len(out))
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// findMember returns the person's row: errOwnerFixed for the owner's, errMemberNotFound for none.
func findMember(ctx context.Context, q db.Querier, tripID int64, email string) (db.ListTripMembersRow, error) {
	rows, err := q.ListTripMembers(ctx, tripID)
	if err != nil {
		return db.ListTripMembersRow{}, err
	}
	for _, m := range rows {
		if m.Email != email {
			continue
		}
		if role(m.Role) == roleOwner {
			return db.ListTripMembersRow{}, errOwnerFixed
		}
		return m, nil
	}
	return db.ListTripMembersRow{}, errMemberNotFound
}
