package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

const (
	maxOwnedTrips    = 200
	maxTripNameRunes = 100
	maxTripDays      = 365
	minTripYear      = 1900
	maxTripYear      = 2200
	maxZoneNameLen   = 64
	statusActive     = "active"
	statusDraft      = "draft"
	dateLayout       = "2006-01-02"
)

// ---- roles and the one authorisation check -------------------------------------------------------------------------------

type role string

const (
	roleOwner  role = "owner"
	roleEditor role = "editor"
	roleViewer role = "viewer"
)

type tripAction int

const (
	actRead tripAction = iota + 1 // trip fields, visible to every member
	actEdit                       // trip fields, owner and editor
	actDelete
	actEditPlan      // custom types and items, owner and editor
	actManageMembers // add, re-role and remove people, owner only
	actAddIdea       // add an idea, and change or remove one's own: every member (owner, editor, viewer)
	actMark          // say "I'm in" on an option or an idea, and take it back: every member (owner, editor, viewer)
	actTick          // tick a to-do done or not done: every member (owner, editor, viewer)
)

// allows is the one role table. Fail closed: only the pairs listed here are true; an unknown role or action is false.
func (r role) allows(a tripAction) bool {
	switch r {
	case roleOwner:
		switch a {
		case actRead, actEdit, actDelete, actEditPlan, actManageMembers, actAddIdea, actMark, actTick:
			return true
		}
	case roleEditor:
		switch a {
		case actRead, actEdit, actEditPlan, actAddIdea, actMark, actTick:
			return true
		}
	case roleViewer:
		switch a {
		case actRead, actAddIdea, actMark, actTick:
			return true
		}
	}
	return false
}

var (
	errTripNotFound = errors.New("trip not found")
	errRoleDenied   = errors.New("role denied")
	errTooManyTrips = errors.New("too many trips")
)

// versionConflictError carries the stored trip a stale save lost to, and the version the caller expected.
type versionConflictError struct {
	current  tripView
	expected int64
}

func (e *versionConflictError) Error() string { return "version conflict" }

// validationError is a request-field failure; code is the 400 body's error code.
type validationError struct{ code string }

func (e *validationError) Error() string { return "validation: " + e.code }

type tripAccess struct {
	trip db.Trip
	role role
}

// authorize reads the trip joined to the actor's membership and decides, failing closed: no row, or a non-active trip
// seen by a non-owner, is not found; an owner of a trip whose status is neither active nor draft is not found; a role
// that does not allow the action is denied.
func authorize(ctx context.Context, q db.Querier, actor string, tripID int64, act tripAction, lock bool) (tripAccess, error) {
	var (
		trip db.Trip
		r    string
	)
	if lock {
		row, err := q.GetTripForMemberForUpdate(ctx, db.GetTripForMemberForUpdateParams{TripID: tripID, Email: actor})
		if err != nil {
			return tripAccess{}, mapNoRows(err)
		}
		trip, r = row.Trip, row.Role
	} else {
		row, err := q.GetTripForMember(ctx, db.GetTripForMemberParams{TripID: tripID, Email: actor})
		if err != nil {
			return tripAccess{}, mapNoRows(err)
		}
		trip, r = row.Trip, row.Role
	}
	rl := role(r)
	if trip.Status != statusActive && rl != roleOwner {
		return tripAccess{}, errTripNotFound
	}
	if trip.Status != statusActive && trip.Status != statusDraft {
		return tripAccess{}, errTripNotFound
	}
	if !rl.allows(act) {
		return tripAccess{}, errRoleDenied
	}
	return tripAccess{trip: trip, role: rl}, nil
}

func mapNoRows(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return errTripNotFound
	}
	return err
}

// ---- request parsing ---------------------------------------------------------------------------------------------------

// tripRequest is the raw decoded body; a nil field means the key was absent.
type tripRequest struct {
	Name      json.RawMessage `json:"name"`
	StartDate json.RawMessage `json:"start_date"`
	EndDate   json.RawMessage `json:"end_date"`
	TimeZone  json.RawMessage `json:"time_zone"`
	Version   json.RawMessage `json:"version"`
	Status    json.RawMessage `json:"status"`
}

type tripInput struct {
	Name, TimeZone string
	Start, End     time.Time
}

var integerRE = regexp.MustCompile(`^-?[0-9]+$`)

// rawString decodes a JSON string; absent, null and every other type fail.
func rawString(raw json.RawMessage) (string, bool) {
	if raw == nil {
		return "", false
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", false
	}
	if strings.TrimSpace(string(raw)) == "null" { // Unmarshal of null into a string succeeds with ""
		return "", false
	}
	return s, true
}

// parseVersion reads the expected version: a JSON integer of at least 1, nothing else.
func parseVersion(rawVersion json.RawMessage) (int64, error) {
	raw := strings.TrimSpace(string(rawVersion))
	if !integerRE.MatchString(raw) {
		return 0, &validationError{code: "invalid_version"}
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || v < 1 {
		return 0, &validationError{code: "invalid_version"}
	}
	return v, nil
}

func parseDate(s string) (time.Time, bool) {
	if len(s) != len(dateLayout) {
		return time.Time{}, false
	}
	t, err := time.Parse(dateLayout, s)
	if err != nil || t.Year() < minTripYear || t.Year() > maxTripYear {
		return time.Time{}, false
	}
	return t, true
}

// validZone trims the name and accepts only a zone time.LoadLocation resolves ("" and "Local" are not a person's zone).
func validZone(name string) (string, bool) {
	name = strings.TrimSpace(name)
	if name == "" || len(name) > maxZoneNameLen || name == "Local" {
		return "", false
	}
	if _, err := time.LoadLocation(name); err != nil {
		return "", false
	}
	return name, true
}

// parse validates in the fixed precedence: invalid_body, status_not_allowed, invalid_name, invalid_date, invalid_dates,
// invalid_zone, invalid_version. The version is returned (and checked) only when needVersion.
func parse(req tripRequest, needVersion bool) (tripInput, int64, error) {
	name, okName := rawString(req.Name)
	startS, okStart := rawString(req.StartDate)
	endS, okEnd := rawString(req.EndDate)
	zoneS, okZone := rawString(req.TimeZone)
	if !okName || !okStart || !okEnd || !okZone {
		return tripInput{}, 0, &validationError{code: "invalid_body"}
	}
	if req.Status != nil {
		return tripInput{}, 0, &validationError{code: "status_not_allowed"}
	}
	name = strings.TrimSpace(name)
	if n := utf8.RuneCountInString(name); n < 1 || n > maxTripNameRunes || strings.ContainsRune(name, 0) {
		return tripInput{}, 0, &validationError{code: "invalid_name"}
	}
	start, okS := parseDate(startS)
	end, okE := parseDate(endS)
	if !okS || !okE {
		return tripInput{}, 0, &validationError{code: "invalid_date"}
	}
	if end.Before(start) || end.Sub(start) > maxTripDays*24*time.Hour {
		return tripInput{}, 0, &validationError{code: "invalid_dates"}
	}
	zone, ok := validZone(zoneS)
	if !ok {
		return tripInput{}, 0, &validationError{code: "invalid_zone"}
	}
	var version int64
	if needVersion {
		v, err := parseVersion(req.Version)
		if err != nil {
			return tripInput{}, 0, err
		}
		version = v
	}
	return tripInput{Name: name, TimeZone: zone, Start: start, End: end}, version, nil
}

// ---- views -------------------------------------------------------------------------------------------------------------

type tripView struct {
	Trip db.Trip
	Role role
}

type tripOut struct {
	ID        int64  `json:"id"`
	Name      string `json:"name"`
	StartDate string `json:"start_date"`
	EndDate   string `json:"end_date"`
	TimeZone  string `json:"time_zone"`
	Status    string `json:"status"`
	Version   int64  `json:"version"`
	Role      string `json:"role"`
	UpdatedAt string `json:"updated_at"`
}

// tripJSON is the one rendering of a trip.
func tripJSON(v tripView) tripOut {
	t := v.Trip
	return tripOut{ID: t.ID, Name: t.Name, StartDate: t.StartDate.Time.Format(dateLayout), EndDate: t.EndDate.Time.Format(dateLayout),
		TimeZone: t.TimeZone, Status: t.Status, Version: t.Version, Role: string(v.Role),
		UpdatedAt: t.UpdatedAt.Time.UTC().Format(time.RFC3339)}
}

// ---- the service -------------------------------------------------------------------------------------------------------

// tripService is the only path to trip reads and writes.
type tripService struct {
	store db.Querier
	tx    Transactor
	log   *slog.Logger
}

func newTripService(store db.Querier, tx Transactor, log *slog.Logger) *tripService {
	return &tripService{store: store, tx: tx, log: log}
}

func (s *tripService) logger() *slog.Logger {
	if s.log == nil {
		return slog.Default()
	}
	return s.log
}

func pgDate(t time.Time) pgtype.Date { return pgtype.Date{Time: t, Valid: true} }

func (s *tripService) Create(ctx context.Context, actor string, req tripRequest) (tripView, error) {
	if actor == "" { // deliberate fail-closed defence in depth: the handler never passes an empty actor
		return tripView{}, errors.New("create trip: empty actor")
	}
	in, _, err := parse(req, false)
	if err != nil {
		return tripView{}, err
	}
	var out tripView
	err = s.tx.InTx(ctx, func(q db.Querier) error {
		if err := q.LockPersonTrips(ctx, actor); err != nil {
			return err
		}
		n, err := q.CountOwnedTrips(ctx, actor)
		if err != nil {
			return err
		}
		if n >= maxOwnedTrips {
			s.logger().Info("trip cap reached", "count", maxOwnedTrips)
			return errTooManyTrips
		}
		t, err := q.InsertTrip(ctx, db.InsertTripParams{Name: in.Name, StartDate: pgDate(in.Start), EndDate: pgDate(in.End), TimeZone: in.TimeZone})
		if err != nil {
			return err
		}
		if err := q.InsertTripMember(ctx, db.InsertTripMemberParams{TripID: t.ID, Email: actor, Role: string(roleOwner)}); err != nil {
			return err
		}
		out = tripView{Trip: t, Role: roleOwner}
		return nil
	})
	if err != nil {
		return tripView{}, err
	}
	return out, nil
}

func (s *tripService) List(ctx context.Context, actor string) ([]tripView, error) {
	rows, err := s.store.ListActiveTripsForMember(ctx, actor)
	if err != nil {
		return nil, err
	}
	out := make([]tripView, 0, len(rows))
	for _, r := range rows {
		if !role(r.Role).allows(actRead) {
			continue
		}
		out = append(out, tripView{Trip: r.Trip, Role: role(r.Role)})
	}
	return out, nil
}

func (s *tripService) Get(ctx context.Context, actor string, tripID int64) (tripView, error) {
	acc, err := authorize(ctx, s.store, actor, tripID, actRead, false)
	if err != nil {
		return tripView{}, err
	}
	return tripView{Trip: acc.trip, Role: acc.role}, nil
}

// Update checks, in order: authorize (trip row locked), parse (invalid body wins), version compare (stale beats strand),
// strand check (409 dates_strand_items naming the items and day ideas the new dates would leave outside), then the versioned update.
func (s *tripService) Update(ctx context.Context, actor string, tripID int64, req tripRequest) (tripView, error) {
	var out tripView
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		acc, err := authorize(ctx, q, actor, tripID, actEdit, true)
		if err != nil {
			return err
		}
		in, expected, err := parse(req, true)
		if err != nil {
			return err
		}
		if acc.trip.Version != expected {
			return &versionConflictError{current: tripView{Trip: acc.trip, Role: acc.role}, expected: expected}
		}
		stranded, err := q.ListItemsOutsideDates(ctx, db.ListItemsOutsideDatesParams{TripID: tripID,
			StartDate: pgDate(in.Start), EndDate: pgDate(in.End)})
		if err != nil {
			return err
		}
		strandedIdeas, err := q.ListIdeasOutsideDates(ctx, db.ListIdeasOutsideDatesParams{TripID: tripID,
			StartDate: pgDate(in.Start), EndDate: pgDate(in.End)})
		if err != nil {
			return err
		}
		if len(stranded) > 0 || len(strandedIdeas) > 0 {
			s.log.Info("trip dates strand items", "trip_id", tripID, "count", len(stranded), "ideas", len(strandedIdeas))
			refs := make([]itemRef, 0, len(stranded))
			for _, u := range stranded {
				refs = append(refs, itemRef{ID: u.ID, Title: u.Title, StartDate: u.StartDate, EndDate: u.EndDate})
			}
			ideas := make([]ideaRef, 0, len(strandedIdeas))
			for _, u := range strandedIdeas {
				ideas = append(ideas, ideaRef{ID: u.ID, Title: u.Title, Day: u.Day})
			}
			return &recordsInUseError{code: "dates_strand_items", items: refs, ideas: ideas}
		}
		t, err := q.UpdateTripVersioned(ctx, db.UpdateTripVersionedParams{Name: in.Name, StartDate: pgDate(in.Start),
			EndDate: pgDate(in.End), TimeZone: in.TimeZone, ID: tripID, ExpectedVersion: expected})
		if errors.Is(err, pgx.ErrNoRows) {
			return &versionConflictError{current: tripView{Trip: acc.trip, Role: acc.role}, expected: expected}
		}
		if err != nil {
			return err
		}
		out = tripView{Trip: t, Role: acc.role}
		return nil
	})
	if err != nil {
		return tripView{}, err
	}
	return out, nil
}

func (s *tripService) Delete(ctx context.Context, actor string, tripID int64, req tripRequest) error {
	return s.tx.InTx(ctx, func(q db.Querier) error {
		acc, err := authorize(ctx, q, actor, tripID, actDelete, true)
		if err != nil {
			return err
		}
		expected, err := parseVersion(req.Version)
		if err != nil {
			return err
		}
		if acc.trip.Version != expected {
			return &versionConflictError{current: tripView{Trip: acc.trip, Role: acc.role}, expected: expected}
		}
		n, err := q.DeleteTrip(ctx, tripID)
		if err != nil {
			return err
		}
		if n == 0 {
			return fmt.Errorf("delete trip: %w", errTripNotFound)
		}
		return nil
	})
}
