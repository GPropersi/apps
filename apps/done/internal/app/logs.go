package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// logOpFields is the allowed body keys of the log route (payload version 1, frozen).
var logOpFields = []string{"v", "op_id", "kind", "day", "tapped_at", "delta", "count", "note"}

// logWriteOutcome is what applyLogWrite decided. The zero value is unhandled and never maps to a 200.
type logWriteOutcome int

const (
	logApplied logWriteOutcome = iota + 1
	logReplayed
	logNotFound
	logPayloadMismatch
	logOpExpired
	logFutureTappedAt
	logFutureDay
	logKindMismatch
)

var logOutcomeNames = map[logWriteOutcome]string{
	logApplied:         "applied",
	logReplayed:        "replayed",
	logNotFound:        "not_found",
	logPayloadMismatch: "payload_mismatch",
	logOpExpired:       "op_expired",
	logFutureTappedAt:  "future_tapped_at",
	logFutureDay:       "future_day",
	logKindMismatch:    "kind_mismatch",
}

// String is the log name of the outcome ("" for an unhandled value).
func (o logWriteOutcome) String() string { return logOutcomeNames[o] }

// errUnknownLogKind is returned for a zero or out-of-range kind: such an op is never applied.
var errUnknownLogKind = errors.New("unknown log kind")

// logWeekJSON is the week block of a write response.
type logWeekJSON struct {
	Start    string `json:"start"`
	Progress int    `json:"progress"`
	Target   int    `json:"target"`
}

// logWriteJSON is the 200 body of a log write and the value stored in applied_ops.result (with Replayed false).
type logWriteJSON struct {
	V                int          `json:"v"`
	OpID             string       `json:"op_id"`
	Day              string       `json:"day"`
	Done             bool         `json:"done"`
	Count            int          `json:"count"`
	AppliedDelta     int          `json:"applied_delta"`
	DayTotal         int          `json:"day_total"`
	Note             *string      `json:"note"`
	Week             *logWeekJSON `json:"week"`
	GoalReached      bool         `json:"goal_reached"`
	TargetReached    bool         `json:"target_reached"`
	MilestoneReached *int         `json:"milestone_reached"`
	Replayed         bool         `json:"replayed"`
}

// logSnapshot is the state a write reads before and after it applies: the viewer's own row, the day's combined count
// in the item's sharing scope, the week's progress and the all-time total.
type logSnapshot struct {
	own      db.Log
	hasRow   bool
	dayTotal int64
	progress int
	allTime  int64
}

// logWrite carries what one write needs after the check order has passed.
type logWrite struct {
	viewer    string
	itemID    int64
	op        logOp
	now       time.Time
	today     Day
	item      db.GetViewerItemRow
	scope     pgtype.Text // the viewer in Each mode, NULL (everyone) in Together mode
	weekStart Day
	hasWeek   bool
	goal      int64
}

func toPGDate(d Day) pgtype.Date { return pgtype.Date{Time: d.utc(), Valid: true} }

func pgTime(t time.Time) pgtype.Timestamptz { return pgtype.Timestamptz{Time: t, Valid: true} }

// applyLogWrite runs the published check order in one transaction. A refusal (any outcome but logApplied and
// logReplayed) writes nothing. A zero or out-of-range kind is an error before any store call.
func applyLogWrite(ctx context.Context, tx Transactor, viewer string, itemID int64, op logOp, now time.Time) (logWriteJSON, logWriteOutcome, int, error) {
	if op.Kind.String() == "" {
		return logWriteJSON{}, 0, 0, errUnknownLogKind
	}
	var res logWriteJSON
	var pruned int
	var outcome logWriteOutcome
	err := tx.InTx(ctx, func(q db.Querier) (err error) {
		res, outcome, pruned, err = applyLogTx(ctx, q, viewer, itemID, op, now)
		return err
	})
	if err != nil {
		return logWriteJSON{}, 0, 0, err
	}
	return res, outcome, pruned, nil
}

// applyLogTx is the body of the transaction: the item lock first, then the checks in order, then the write.
func applyLogTx(ctx context.Context, q db.Querier, viewer string, itemID int64, op logOp, now time.Time) (logWriteJSON, logWriteOutcome, int, error) {
	if err := lockItemForMember(ctx, q, itemID, viewer); err != nil {
		if errors.Is(err, errItemNotFound) {
			return logWriteJSON{}, logNotFound, 0, nil
		}
		return logWriteJSON{}, 0, 0, err
	}
	hash := opHash(op)
	if res, outcome, done, err := checkAppliedOp(ctx, q, viewer, itemID, op, hash); done || err != nil {
		return res, outcome, 0, err
	}
	if outcome := checkTappedAt(op, now); outcome != 0 {
		return logWriteJSON{}, outcome, 0, nil
	}
	clock, err := viewerDay(ctx, q, viewer, now)
	if err != nil {
		return logWriteJSON{}, 0, 0, err
	}
	today, weekStart := clock.today, clock.weekStart
	if op.Day.utc().After(today.AddDays(futureToleranceDays).utc()) {
		return logWriteJSON{}, logFutureDay, 0, nil
	}
	item, err := q.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: itemID, ViewerEmail: viewer})
	if err != nil {
		return logWriteJSON{}, 0, 0, err // the membership check just passed, so a missing row is unexpected: fail closed
	}
	if !kindFitsMode(op.Kind, item.Mode) {
		return logWriteJSON{}, logKindMismatch, 0, nil
	}
	w := newLogWrite(viewer, itemID, op, now, today, weekStart, item)
	res, pruned, err := w.apply(ctx, q, hash)
	if err != nil {
		return logWriteJSON{}, 0, 0, err
	}
	return res, logApplied, pruned, nil
}

// checkAppliedOp is check-order step 2. done is true when the op was found: a replay (the stored result with
// replayed true) or a payload mismatch.
func checkAppliedOp(ctx context.Context, q db.Querier, viewer string, itemID int64, op logOp, hash []byte) (res logWriteJSON, outcome logWriteOutcome, done bool, err error) {
	row, err := q.GetAppliedOp(ctx, db.GetAppliedOpParams{ItemID: itemID, Email: viewer, OpID: op.OpID})
	if errors.Is(err, pgx.ErrNoRows) {
		return logWriteJSON{}, 0, false, nil
	}
	if err != nil {
		return logWriteJSON{}, 0, false, err
	}
	if !bytes.Equal(row.PayloadHash, hash) {
		return logWriteJSON{}, logPayloadMismatch, true, nil
	}
	if err := json.Unmarshal(row.Result, &res); err != nil {
		return logWriteJSON{}, 0, false, fmt.Errorf("stored op result: %w", err)
	}
	res.Replayed = true
	return res, logReplayed, true, nil
}

// checkTappedAt is check-order steps 3 and 4; it returns 0 when tapped_at passes both.
func checkTappedAt(op logOp, now time.Time) logWriteOutcome {
	if op.TappedAt.Before(now.Add(-opRetentionDays * 24 * time.Hour)) {
		return logOpExpired
	}
	if op.TappedAt.After(now.Add(futureTolerance)) {
		return logFutureTappedAt
	}
	return 0
}

// kindFitsMode reports whether the write kind may be used on an item of the mode. Anything unknown is refused.
func kindFitsMode(k logKind, mode string) bool {
	switch k {
	case logKindAdd, logKindRemove:
		return mode == "once"
	case logKindDelta, logKindSetCount:
		return mode == "counts"
	case logKindNote:
		return mode == "once" || mode == "counts"
	}
	return false
}

func newLogWrite(viewer string, itemID int64, op logOp, now time.Time, today Day, weekStart WeekStartDay, item db.GetViewerItemRow) *logWrite {
	w := &logWrite{viewer: viewer, itemID: itemID, op: op, now: now, today: today, item: item,
		goal: dayGoal(item.Mode, int(item.DailyGoal.Int32))}
	if item.SharingMode != "together" {
		w.scope = pgtype.Text{String: viewer, Valid: true}
	}
	w.hasWeek = item.TargetKind == "total" || item.TargetKind == "days"
	w.weekStart = WeekStart(op.Day, weekStart)
	return w
}

// window is the inclusive day range one snapshot reads: the week when the item has a target, else just the day.
func (w *logWrite) window() (from, to Day) {
	if w.hasWeek {
		return w.weekStart, w.weekStart.AddDays(6)
	}
	return w.op.Day, w.op.Day
}

// snapshot reads the state the response and the flags are computed from.
func (w *logWrite) snapshot(ctx context.Context, q db.Querier) (logSnapshot, error) {
	var s logSnapshot
	row, err := q.GetLog(ctx, db.GetLogParams{ItemID: w.itemID, Email: w.viewer, Day: toPGDate(w.op.Day)})
	switch {
	case err == nil:
		s.own, s.hasRow = row, true
	case !errors.Is(err, pgx.ErrNoRows):
		return s, err
	}
	from, to := w.window()
	rows, err := q.ListDayCounts(ctx, db.ListDayCountsParams{ItemID: w.itemID, Email: w.scope, FromDay: toPGDate(from), ToDay: toPGDate(to)})
	if err != nil {
		return s, err
	}
	counts := make(map[Day]int64, len(rows))
	for _, r := range rows {
		d := dayOf(r.Day.Time)
		counts[d] = r.Total
	}
	s.dayTotal = counts[w.op.Day]
	if w.item.Mode == "once" && s.dayTotal > 0 {
		s.dayTotal = 1 // a once item's done day is 1, however many members logged it
	}
	if w.hasWeek {
		s.progress = weekProgress(w.item.TargetKind, w.goal, counts)
	}
	s.allTime, err = allTimeTally(ctx, q, w.item, w.scope)
	return s, err
}

// allTimeTally is the all-time tally unit of an item in a scope: the number of done days for a once item (so a
// Together once item counts a day once however many members logged it), else the sum of counts.
func allTimeTally(ctx context.Context, q db.Querier, item db.GetViewerItemRow, scope pgtype.Text) (int64, error) {
	if item.Mode == "once" {
		return q.CountItemDoneDays(ctx, db.CountItemDoneDaysParams{ItemID: item.ID, Email: scope})
	}
	return q.SumItemCount(ctx, db.SumItemCountParams{ItemID: item.ID, Email: scope})
}

// nextLog is the count and note a write leaves on the viewer's row.
func nextLog(old logSnapshot, op logOp) (count int32, note pgtype.Text) {
	count = old.own.Count
	note = old.own.Note
	switch op.Kind {
	case logKindAdd:
		count = 1
	case logKindRemove:
		count = 0
	case logKindDelta:
		count = int32(max(0, min(int(old.own.Count)+op.Delta, maxDailyCount)))
	case logKindSetCount:
		count = int32(op.Count)
	case logKindNote:
		note = op.Note
	}
	return count, note
}

// store persists the new row: an empty one (count 0, no note) is deleted, never updated; an unchanged one is left alone.
func (w *logWrite) store(ctx context.Context, q db.Querier, old logSnapshot, count int32, note pgtype.Text) error {
	empty := count == 0 && !note.Valid
	switch {
	case empty && old.hasRow:
		return q.DeleteLog(ctx, db.DeleteLogParams{ItemID: w.itemID, Email: w.viewer, Day: toPGDate(w.op.Day)})
	case empty:
		return nil
	case old.hasRow && old.own.Count == count && old.own.Note == note:
		return nil
	}
	return q.SetLog(ctx, db.SetLogParams{ItemID: w.itemID, Email: w.viewer, Day: toPGDate(w.op.Day), Count: count, Note: note,
		Now: pgTime(w.now)})
}

// sharedCheck reports whether the item is one shared check for the day: a once-a-day item in Together mode, where any
// member may clear the day for everyone.
func (w *logWrite) sharedCheck() bool {
	return w.item.Mode == "once" && w.item.SharingMode == "together"
}

// clearsSharedDay reports whether the write is a remove on a shared check, which acts on every member's row.
func (w *logWrite) clearsSharedDay() bool {
	return w.sharedCheck() && w.op.Kind == logKindRemove
}

// clearSharedDay clears the day for every member: rows without a note are deleted first, then the rows that remain
// (they hold a note) are set to count 0, so a noted row is never left breaking logs_content_check.
func (w *logWrite) clearSharedDay(ctx context.Context, q db.Querier) error {
	day := toPGDate(w.op.Day)
	if err := q.DeleteDayLogsWithoutNote(ctx, db.DeleteDayLogsWithoutNoteParams{ItemID: w.itemID, Day: day}); err != nil {
		return err
	}
	return q.ZeroDayCounts(ctx, db.ZeroDayCountsParams{ItemID: w.itemID, Day: day, Now: pgTime(w.now)})
}

// write applies the op to the store: a remove on a shared check clears the whole day, anything else changes the
// viewer's own row.
func (w *logWrite) write(ctx context.Context, q db.Querier, before logSnapshot) error {
	if w.clearsSharedDay() {
		return w.clearSharedDay(ctx, q)
	}
	count, note := nextLog(before, w.op)
	return w.store(ctx, q, before, count, note)
}

// appliedDelta is the change the response reports for Undo: on a shared check an add or remove reports the change to
// the shared day (1, -1 or 0), otherwise the change to the viewer's own row.
func (w *logWrite) appliedDelta(before, after logSnapshot) int {
	if w.sharedCheck() && (w.op.Kind == logKindAdd || w.op.Kind == logKindRemove) {
		return int(after.dayTotal) - int(before.dayTotal)
	}
	return int(after.own.Count) - int(before.own.Count)
}

// apply is check-order step 7: write, compute the response from the before and after state, store the op, prune.
func (w *logWrite) apply(ctx context.Context, q db.Querier, hash []byte) (logWriteJSON, int, error) {
	before, err := w.snapshot(ctx, q)
	if err != nil {
		return logWriteJSON{}, 0, err
	}
	if err := w.write(ctx, q, before); err != nil {
		return logWriteJSON{}, 0, err
	}
	after, err := w.snapshot(ctx, q)
	if err != nil {
		return logWriteJSON{}, 0, err
	}
	res := w.response(before, after)
	stored, err := json.Marshal(res)
	if err != nil {
		return logWriteJSON{}, 0, err
	}
	if err := q.InsertAppliedOp(ctx, db.InsertAppliedOpParams{ItemID: w.itemID, Email: w.viewer, OpID: w.op.OpID,
		PayloadHash: hash, Result: stored, CreatedAt: pgTime(w.now)}); err != nil {
		return logWriteJSON{}, 0, err
	}
	pruned, err := q.PruneAppliedOps(ctx, db.PruneAppliedOpsParams{
		Cutoff: pgTime(w.now.Add(-(opRetentionDays + futureToleranceDays) * 24 * time.Hour)), Batch: opPruneBatch})
	if err != nil {
		return logWriteJSON{}, 0, err
	}
	return res, int(pruned), nil
}

// response builds the 200 body. The flags fire only for a write whose day is today.
func (w *logWrite) response(before, after logSnapshot) logWriteJSON {
	res := logWriteJSON{
		V: logOpVersion, OpID: w.op.OpID, Day: w.op.Day.String(),
		Done: after.own.Count > 0, Count: int(after.own.Count), AppliedDelta: w.appliedDelta(before, after),
		DayTotal: int(after.dayTotal),
	}
	if after.hasRow && after.own.Note.Valid {
		n := after.own.Note.String
		res.Note = &n
	}
	if w.hasWeek {
		res.Week = &logWeekJSON{Start: w.weekStart.String(), Progress: after.progress, Target: int(w.item.TargetValue.Int32)}
	}
	if w.op.Day != w.today {
		return res
	}
	res.GoalReached = w.item.TargetKind == "days" && w.item.Mode == "counts" && crossed(before.dayTotal, after.dayTotal, w.goal)
	res.TargetReached = w.hasWeek && crossed(int64(before.progress), int64(after.progress), int64(w.item.TargetValue.Int32))
	if m, ok := milestoneCrossed(before.allTime, after.allTime); ok {
		res.MilestoneReached = &m
	}
	return res
}

// handleLogWrite serves POST /api/items/{id}/logs. Checks run in order: member auth, item id, body shape, op fields,
// then the transactional apply, whose outcome writeLogOutcome maps to a status.
func (s *Server) handleLogWrite(w http.ResponseWriter, r *http.Request) {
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
	o, be := decodeObject(r, logOpFields...)
	if be != nil {
		be.write(w)
		return
	}
	op, field, ok := parseLogOp(o)
	if !ok {
		writeInvalid(w, field)
		return
	}
	res, outcome, pruned, err := applyLogWrite(r.Context(), s.Tx, viewer, id, op, s.now())
	if err != nil {
		s.Logger.Error("log write failed", "err_class", errClass(err), "kind", op.Kind.String())
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	s.Logger.Info("log write", "kind", op.Kind.String(), "outcome", outcome.String(), "pruned", pruned)
	writeLogOutcome(w, outcome, res)
}

// writeLogOutcome answers one outcome. Anything not listed (the zero value included) fails closed as 500 internal.
func writeLogOutcome(w http.ResponseWriter, outcome logWriteOutcome, body logWriteJSON) {
	switch outcome {
	case logApplied, logReplayed:
		writeJSON(w, http.StatusOK, body)
	case logNotFound:
		writeError(w, http.StatusNotFound, "not_found")
	case logPayloadMismatch:
		writeInvalid(w, "op_id")
	case logOpExpired:
		writeError(w, http.StatusBadRequest, "op_expired")
	case logFutureTappedAt:
		writeError(w, http.StatusBadRequest, "future_tapped_at")
	case logFutureDay:
		writeError(w, http.StatusBadRequest, "future_day")
	case logKindMismatch:
		writeInvalid(w, "kind")
	default:
		writeError(w, http.StatusInternalServerError, "internal")
	}
}
