package app

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

const (
	minChoiceOptions = 2
	maxChoiceOptions = 6

	partAny       = "any"
	partMorning   = "morning"
	partAfternoon = "afternoon"
	partEvening   = "evening"
)

var (
	errTooFewOptions      = errors.New("too few options")
	errTooManyOptions     = errors.New("too many options")
	errOptionsNotTogether = errors.New("options not together")

	// slotSortMinutes mirrors SLOT_MINUTES in web timeline.ts: the minute a slot sorts at.
	slotSortMinutes = map[string]int{partMorning: 9 * 60, partAfternoon: 13 * 60, partEvening: 18 * 60}
)

// ---- the part-of-day rule and the timeline order -------------------------------------------------------------------------

// partOfDay is the one part-of-day rule: the slot when set, else the local start time (before 12:00 morning, 12:00 to
// 16:59 afternoon, 17:00 and later evening), else "any". Fail closed: an unknown slot value is "any".
func partOfDay(it db.Item) string {
	if it.Slot.Valid {
		if _, ok := slotSortMinutes[it.Slot.String]; ok {
			return it.Slot.String
		}
		return partAny
	}
	if it.StartTime.Valid {
		hour, _ := clockParts(it.StartTime)
		switch {
		case hour < 12:
			return partMorning
		case hour < 17:
			return partAfternoon
		default:
			return partEvening
		}
	}
	return partAny
}

// groupable is false for a stay or travel item, which can never be an option.
func groupable(it db.Item) bool { return it.Type != itemTypeStay && it.Type != itemTypeTravel }

// itemSortKey is web timeline.ts sortKey: a timed plan is minutes*2, a slot plan slot minutes*2+1, an any-time plan last.
func itemSortKey(it db.Item) int64 {
	if it.StartTime.Valid {
		h, m := clockParts(it.StartTime)
		return int64(h*60+m) * 2
	}
	if it.Slot.Valid {
		if mins, ok := slotSortMinutes[it.Slot.String]; ok {
			return int64(mins)*2 + 1
		}
	}
	return 1 << 53
}

// sortItemsInTimelineOrder orders items by start_date, then sort key, then id.
func sortItemsInTimelineOrder(items []db.Item) {
	slices.SortFunc(items, func(a, b db.Item) int {
		if c := a.StartDate.Time.Compare(b.StartDate.Time); c != 0 {
			return c
		}
		if c := cmp.Compare(itemSortKey(a), itemSortKey(b)); c != 0 {
			return c
		}
		return cmp.Compare(a.ID, b.ID)
	})
}

// ---- request parsing -----------------------------------------------------------------------------------------------------

// choiceRequest is the raw decoded body of a choice write; a nil field means the key was absent.
type choiceRequest struct {
	ItemIDs json.RawMessage `json:"item_ids"`
	Version json.RawMessage `json:"version"`
}

// parseOptionIDs reads item_ids: an array of positive integers without duplicates, else invalid_options.
func parseOptionIDs(raw json.RawMessage) ([]int64, error) {
	var elems []json.RawMessage
	if raw == nil || json.Unmarshal(raw, &elems) != nil || elems == nil {
		return nil, invalid("invalid_options")
	}
	ids := make([]int64, 0, len(elems))
	for _, e := range elems {
		s := strings.TrimSpace(string(e))
		id, err := strconv.ParseInt(s, 10, 64)
		if !integerRE.MatchString(s) || err != nil || id < 1 || slices.Contains(ids, id) {
			return nil, invalid("invalid_options")
		}
		ids = append(ids, id)
	}
	return ids, nil
}

// checkOptionCount is too_few_options below 2 and too_many_options above 6.
func checkOptionCount(ids []int64) error {
	if len(ids) < minChoiceOptions {
		return errTooFewOptions
	}
	if len(ids) > maxChoiceOptions {
		return errTooManyOptions
	}
	return nil
}

// ---- errors --------------------------------------------------------------------------------------------------------------

// optionIDsError is a 409 `{error, ids}`: the option ids that failed one check (every offender, in request order).
type optionIDsError struct {
	code string
	ids  []int64
}

func (e *optionIDsError) Error() string { return e.code }

// itemInChoiceError refuses an item edit that would take a grouped plan out of its day or part of day, or turn it into a
// stay or travel: a 409 `{error: item_in_choice, choice: {id, titles}}`; titles are the other options' titles in timeline order.
type itemInChoiceError struct {
	choiceID int64
	titles   []string
}

func (e *itemInChoiceError) Error() string { return "item_in_choice" }

// choiceOfItem returns the id of the choice the item is an option of; the bool is false when it is in none.
func choiceOfItem(ctx context.Context, q db.Querier, tripID, itemID int64) (int64, bool, error) {
	id, err := q.GetChoiceOfItem(ctx, db.GetChoiceOfItemParams{TripID: tripID, ItemID: itemID})
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	return id, true, nil
}

// refuseLeavingChoice is the item_in_choice rule of UpdateItem: a plan in a choice may not change its day or part of day,
// nor become a stay or travel from a type that is neither. Any other edit passes, including one on a plan an older image
// already turned into a stay or travel (a degenerate choice), since the type then does not change from groupable.
func refuseLeavingChoice(ctx context.Context, q db.Querier, tripID int64, cur db.Item, in itemInput) error {
	choiceID, inChoice, err := choiceOfItem(ctx, q, tripID, cur.ID)
	if err != nil || !inChoice {
		return err
	}
	next := db.Item{Type: in.Type, StartDate: in.StartDate, StartTime: in.StartTime, Slot: in.Slot}
	leaves := !next.StartDate.Time.Equal(cur.StartDate.Time) || partOfDay(next) != partOfDay(cur) ||
		(groupable(cur) && !groupable(next))
	if !leaves {
		return nil
	}
	others, err := loadOptionItems(ctx, q, tripID, choiceID)
	if err != nil {
		return err
	}
	titles := make([]string, 0, len(others))
	for _, it := range others {
		if it.ID != cur.ID {
			titles = append(titles, it.Title)
		}
	}
	return &itemInChoiceError{choiceID: choiceID, titles: titles}
}

// leaveChoiceBeforeDelete runs before a plan is deleted. When the choice would keep fewer than two options it is deleted
// with the marks on the remaining options (the remaining plans are not touched, so their versions stay); otherwise the
// choice version is bumped. The deleted plan's own option row and marks go with it through the cascade.
func leaveChoiceBeforeDelete(ctx context.Context, q db.Querier, tripID, itemID int64) error {
	choiceID, inChoice, err := choiceOfItem(ctx, q, tripID, itemID)
	if err != nil || !inChoice {
		return err
	}
	cur, err := loadChoice(ctx, q, tripID, choiceID)
	if err != nil {
		return err
	}
	ids, err := q.ListChoiceItems(ctx, db.ListChoiceItemsParams{TripID: tripID, ChoiceID: choiceID})
	if err != nil {
		return err
	}
	if len(ids)-1 >= minChoiceOptions {
		n, err := q.BumpChoiceVersioned(ctx, db.BumpChoiceVersionedParams{ID: choiceID, TripID: tripID, ExpectedVersion: cur.Version})
		if err != nil {
			return err
		}
		if n == 0 { // unreachable under the trip lock: the row was just read at this version
			return errItemGone
		}
		return nil
	}
	for _, id := range ids {
		if id == itemID {
			continue
		}
		if _, err := q.DeleteItemMarks(ctx, db.DeleteItemMarksParams{TripID: tripID, ItemID: pgInt8(id)}); err != nil {
			return err
		}
	}
	n, err := q.DeleteChoice(ctx, db.DeleteChoiceParams{ID: choiceID, TripID: tripID})
	if err != nil {
		return err
	}
	if n == 0 { // unreachable under the trip lock
		return errItemGone
	}
	return nil
}

// ---- the service ---------------------------------------------------------------------------------------------------------

// choiceService is the only path to choice writes. Every write is one transaction that takes the trip-row lock first, so
// two writers claiming the same plan are serialised and the second sees the first's membership.
type choiceService struct {
	store db.Querier
	tx    Transactor
	log   *slog.Logger
}

func newChoiceService(store db.Querier, tx Transactor, log *slog.Logger) *choiceService {
	return &choiceService{store: store, tx: tx, log: log}
}

func (s *choiceService) logger() *slog.Logger {
	if s.log == nil {
		return slog.Default()
	}
	return s.log
}

// choiceResult is a stored choice with its options in timeline order.
type choiceResult struct {
	Choice  db.Choice
	ItemIDs []int64
}

// loadOptionItems reads the choice's option items in timeline order. A missing item (impossible under the cascade) is
// skipped.
func loadOptionItems(ctx context.Context, q db.Querier, tripID, choiceID int64) ([]db.Item, error) {
	ids, err := q.ListChoiceItems(ctx, db.ListChoiceItemsParams{TripID: tripID, ChoiceID: choiceID})
	if err != nil {
		return nil, err
	}
	items := make([]db.Item, 0, len(ids))
	for _, id := range ids {
		it, found, err := peekItem(ctx, q, tripID, id)
		if err != nil {
			return nil, err
		}
		if found {
			items = append(items, it)
		}
	}
	sortItemsInTimelineOrder(items)
	return items, nil
}

func idsOf(items []db.Item) []int64 {
	ids := make([]int64, 0, len(items))
	for _, it := range items {
		ids = append(ids, it.ID)
	}
	return ids
}

// resultOf reads the choice's current options.
func resultOf(ctx context.Context, q db.Querier, c db.Choice) (choiceResult, error) {
	items, err := loadOptionItems(ctx, q, c.TripID, c.ID)
	if err != nil {
		return choiceResult{}, err
	}
	return choiceResult{Choice: c, ItemIDs: idsOf(items)}, nil
}

// choiceConflict is the 409 for a choice whose stored version differs from the one the caller sent.
func choiceConflict(ctx context.Context, q db.Querier, c db.Choice, expected int64) error {
	res, err := resultOf(ctx, q, c)
	if err != nil {
		return err
	}
	return &recordConflictError{current: res.out(), kind: "choice", tripID: c.TripID, recordID: c.ID, expected: expected,
		currentVersion: c.Version}
}

// loadChoice reads the trip's choice; a missing one is errItemGone (410).
func loadChoice(ctx context.Context, q db.Querier, tripID, choiceID int64) (db.Choice, error) {
	c, err := q.GetChoice(ctx, db.GetChoiceParams{TripID: tripID, ID: choiceID})
	if errors.Is(err, pgx.ErrNoRows) {
		return db.Choice{}, errItemGone
	}
	return c, err
}

// validateOptions runs the contract's checks after the count, each reporting every offending id: existence
// (option_gone), type (option_type), membership in another choice (item_in_choice; ownChoice is the choice being
// changed, 0 for a create) and togetherness (options_not_together). It returns the option items in timeline order.
func validateOptions(ctx context.Context, q db.Querier, tripID, ownChoice int64, ids []int64) ([]db.Item, error) {
	items := make([]db.Item, 0, len(ids))
	var gone []int64
	for _, id := range ids {
		it, found, err := peekItem(ctx, q, tripID, id)
		if err != nil {
			return nil, err
		}
		if !found {
			gone = append(gone, id)
			continue
		}
		items = append(items, it)
	}
	if len(gone) > 0 {
		return nil, &optionIDsError{code: "option_gone", ids: gone}
	}
	var wrongType []int64
	for _, it := range items {
		if !groupable(it) {
			wrongType = append(wrongType, it.ID)
		}
	}
	if len(wrongType) > 0 {
		return nil, &optionIDsError{code: "option_type", ids: wrongType}
	}
	var taken []int64
	for _, it := range items {
		other, err := q.GetChoiceOfItem(ctx, db.GetChoiceOfItemParams{TripID: tripID, ItemID: it.ID})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if other != ownChoice {
			taken = append(taken, it.ID)
		}
	}
	if len(taken) > 0 {
		return nil, &optionIDsError{code: "item_in_choice", ids: taken}
	}
	first := items[0]
	for _, it := range items[1:] {
		if !it.StartDate.Time.Equal(first.StartDate.Time) || partOfDay(it) != partOfDay(first) {
			return nil, errOptionsNotTogether
		}
	}
	sortItemsInTimelineOrder(items)
	return items, nil
}

// CreateChoice groups the plans into a new choice. Order: authorize, shape, count, then validateOptions. No item changes.
func (s *choiceService) CreateChoice(ctx context.Context, actor string, tripID int64, req choiceRequest) (choiceResult, error) {
	var out choiceResult
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		if _, err := authorize(ctx, q, actor, tripID, actEditPlan, true); err != nil {
			return err
		}
		ids, err := parseOptionIDs(req.ItemIDs)
		if err != nil {
			return err
		}
		if err := checkOptionCount(ids); err != nil {
			return err
		}
		items, err := validateOptions(ctx, q, tripID, 0, ids)
		if err != nil {
			return err
		}
		c, err := q.InsertChoice(ctx, tripID)
		if err != nil {
			return err
		}
		for _, it := range items {
			if err := q.InsertChoiceOption(ctx, db.InsertChoiceOptionParams{ItemID: it.ID, ChoiceID: c.ID, TripID: tripID}); err != nil {
				return err
			}
		}
		out = choiceResult{Choice: c, ItemIDs: idsOf(items)}
		return nil
	})
	if err != nil {
		return choiceResult{}, err
	}
	s.logger().Info("choice created", "trip_id", tripID, "choice_id", out.Choice.ID, "options", len(out.ItemIDs))
	return out, nil
}

// UpdateChoice replaces the option set. Order: authorize, shape (item_ids, then version), count, choice gone (410),
// version (409), then validateOptions. Options that left lose their marks; a changed set bumps the version.
func (s *choiceService) UpdateChoice(ctx context.Context, actor string, tripID, choiceID int64, req choiceRequest) (choiceResult, error) {
	var out choiceResult
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		if _, err := authorize(ctx, q, actor, tripID, actEditPlan, true); err != nil {
			return err
		}
		ids, err := parseOptionIDs(req.ItemIDs)
		if err != nil {
			return err
		}
		expected, err := parseVersion(req.Version)
		if err != nil {
			return err
		}
		if err := checkOptionCount(ids); err != nil {
			return err
		}
		cur, err := loadChoice(ctx, q, tripID, choiceID)
		if err != nil {
			return err
		}
		if cur.Version != expected {
			return choiceConflict(ctx, q, cur, expected)
		}
		items, err := validateOptions(ctx, q, tripID, choiceID, ids)
		if err != nil {
			return err
		}
		res, err := s.applyOptionSet(ctx, q, cur, expected, items)
		if err != nil {
			return err
		}
		out = res
		return nil
	})
	if err != nil {
		return choiceResult{}, err
	}
	s.logger().Info("choice changed", "trip_id", tripID, "choice_id", choiceID, "version", out.Choice.Version, "options", len(out.ItemIDs))
	return out, nil
}

// applyOptionSet makes items the choice's options: the removed options and their marks go, the added ones are inserted
// and, when anything changed, the version is bumped.
func (s *choiceService) applyOptionSet(ctx context.Context, q db.Querier, cur db.Choice, expected int64, items []db.Item) (choiceResult, error) {
	have, err := q.ListChoiceItems(ctx, db.ListChoiceItemsParams{TripID: cur.TripID, ChoiceID: cur.ID})
	if err != nil {
		return choiceResult{}, err
	}
	want := idsOf(items)
	changed := false
	for _, id := range have {
		if slices.Contains(want, id) {
			continue
		}
		changed = true
		if _, err := q.DeleteChoiceOption(ctx, db.DeleteChoiceOptionParams{ItemID: id, TripID: cur.TripID}); err != nil {
			return choiceResult{}, err
		}
		if _, err := q.DeleteItemMarks(ctx, db.DeleteItemMarksParams{TripID: cur.TripID, ItemID: pgInt8(id)}); err != nil {
			return choiceResult{}, err
		}
	}
	for _, id := range want {
		if slices.Contains(have, id) {
			continue
		}
		changed = true
		if err := q.InsertChoiceOption(ctx, db.InsertChoiceOptionParams{ItemID: id, ChoiceID: cur.ID, TripID: cur.TripID}); err != nil {
			return choiceResult{}, err
		}
	}
	if changed {
		n, err := q.BumpChoiceVersioned(ctx, db.BumpChoiceVersionedParams{ID: cur.ID, TripID: cur.TripID, ExpectedVersion: expected})
		if err != nil {
			return choiceResult{}, err
		}
		if n == 0 { // unreachable under the trip lock: the row was just read at this version
			return choiceResult{}, errItemGone
		}
		if cur, err = loadChoice(ctx, q, cur.TripID, cur.ID); err != nil {
			return choiceResult{}, err
		}
	}
	return choiceResult{Choice: cur, ItemIDs: want}, nil
}

// DeleteChoice ungroups. Order: authorize, version syntax, gone (410), version (409). The marks on every former option go
// with it; the items and every other mark stay.
func (s *choiceService) DeleteChoice(ctx context.Context, actor string, tripID, choiceID int64, req choiceRequest) error {
	err := s.tx.InTx(ctx, func(q db.Querier) error {
		if _, err := authorize(ctx, q, actor, tripID, actEditPlan, true); err != nil {
			return err
		}
		expected, err := parseVersion(req.Version)
		if err != nil {
			return err
		}
		cur, err := loadChoice(ctx, q, tripID, choiceID)
		if err != nil {
			return err
		}
		if cur.Version != expected {
			return choiceConflict(ctx, q, cur, expected)
		}
		ids, err := q.ListChoiceItems(ctx, db.ListChoiceItemsParams{TripID: tripID, ChoiceID: choiceID})
		if err != nil {
			return err
		}
		for _, id := range ids {
			if _, err := q.DeleteItemMarks(ctx, db.DeleteItemMarksParams{TripID: tripID, ItemID: pgInt8(id)}); err != nil {
				return err
			}
		}
		n, err := q.DeleteChoice(ctx, db.DeleteChoiceParams{ID: choiceID, TripID: tripID})
		if err != nil {
			return err
		}
		if n == 0 { // unreachable under the trip lock
			return errItemGone
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.logger().Info("choice ungrouped", "trip_id", tripID, "choice_id", choiceID)
	return nil
}
