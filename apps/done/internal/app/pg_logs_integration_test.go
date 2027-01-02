//go:build integration

package app

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// lpEnv is one migrated database with the app backend (2-connection pool) and an admin pool for seeding and checks.
type lpEnv struct {
	t    *testing.T
	be   Backend
	pool *pgxpool.Pool
	seq  *int // op id counter shared by the copies made for subtests
}

func newLP(t *testing.T) *lpEnv {
	t.Helper()
	be, name := newTestDB(t)
	return &lpEnv{t: t, be: be, pool: newAdminPool(t, name), seq: new(int)}
}

// sub is the env bound to a subtest's t, so a Fatal runs on the goroutine of the test that called it.
func (e *lpEnv) sub(t *testing.T) *lpEnv {
	c := *e
	c.t = t
	return &c
}

func (e *lpEnv) nextOpID() string {
	*e.seq++
	return fmt.Sprintf("op-%d", *e.seq)
}

// item inserts an item (value and goal 0 mean NULL) with the given members and returns its id.
func (e *lpEnv) item(mode, sharing, targetKind string, value, goal int, members ...string) int64 {
	e.t.Helper()
	var id int64
	q := `INSERT INTO items (name, mode, sharing_mode, target_kind, target_value, daily_goal)
	      VALUES ('t', $1, $2, $3, NULLIF($4::int, 0), NULLIF($5::int, 0)) RETURNING id`
	if err := e.pool.QueryRow(context.Background(), q, mode, sharing, targetKind, value, goal).Scan(&id); err != nil {
		e.t.Fatalf("seed item: %v", err)
	}
	for _, m := range members {
		seedMember(e.t, e.pool, id, m, 0, 0, false)
	}
	return id
}

func (e *lpEnv) settings(email, zone, weekStart string) {
	e.t.Helper()
	q := "INSERT INTO user_settings (email, time_zone, week_start) VALUES ($1, $2, $3)"
	if _, err := e.pool.Exec(context.Background(), q, email, zone, weekStart); err != nil {
		e.t.Fatalf("seed settings %s: %v", email, err)
	}
}

// row seeds one logs row directly; an empty note is NULL.
func (e *lpEnv) row(id int64, email, day string, count int, note string) {
	e.t.Helper()
	q := "INSERT INTO logs (item_id, email, day, count, note) VALUES ($1, $2, $3::text::date, $4, NULLIF($5, ''))"
	if _, err := e.pool.Exec(context.Background(), q, id, email, day, count, note); err != nil {
		e.t.Fatalf("seed log %s %s: %v", email, day, err)
	}
}

// logState is every logs row of the item as one comparable string.
func (e *lpEnv) logState(id int64) string {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(),
		"SELECT email, day::text, count, coalesce(note, '<null>') FROM logs WHERE item_id = $1 ORDER BY email, day", id)
	if err != nil {
		e.t.Fatal(err)
	}
	defer rows.Close()
	var b strings.Builder
	for rows.Next() {
		var email, day, note string
		var count int
		if err := rows.Scan(&email, &day, &count, &note); err != nil {
			e.t.Fatal(err)
		}
		fmt.Fprintf(&b, "%s|%s|%d|%s;", email, day, count, note)
	}
	return b.String()
}

// lpBody is an op body whose tapped_at is tapped, to the nanosecond.
func lpBody(tapped time.Time, opID, kind, day, extra string) string {
	return lbAt(tapped.UTC().Format(time.RFC3339Nano), opID, kind, day, extra)
}

// applyOp applies one op and fails the test on an error (never call it from a goroutine).
func (e *lpEnv) applyOp(email string, id int64, op logOp, now time.Time) (logWriteJSON, logWriteOutcome) {
	e.t.Helper()
	res, outcome, _, err := applyLogWrite(context.Background(), e.be, email, id, op, now)
	if err != nil {
		e.t.Fatalf("applyLogWrite %s %s: %v", op.OpID, op.Kind, err)
	}
	return res, outcome
}

// op parses a body into a validated op.
func (e *lpEnv) op(now time.Time, kind, day, extra string) logOp {
	e.t.Helper()
	return mustOp(e.t, lpBody(now, e.nextOpID(), kind, day, extra))
}

// applied runs a fresh-op-id write that must apply.
func (e *lpEnv) applied(email string, id int64, now time.Time, kind, day, extra string) logWriteJSON {
	e.t.Helper()
	res, outcome := e.applyOp(email, id, e.op(now, kind, day, extra), now)
	if outcome != logApplied {
		e.t.Fatalf("%s %s %s: outcome %v, want applied", email, kind, day, outcome)
	}
	return res
}

type lpResult struct {
	res     logWriteJSON
	outcome logWriteOutcome
	err     error
}

// holdLock is the shared holdItemLock with its release also registered for test end, so a failing assertion never
// leaves the lock (and its pooled connection) held.
func holdLock(t *testing.T, pool *pgxpool.Pool, itemID int64) (pid int32, release func()) {
	t.Helper()
	_, pid, release = holdItemLock(t, pool, itemID)
	t.Cleanup(release)
	return pid, release
}

// raceWrites runs one write per op as concurrent goroutines (at most 2: the app pool), all blocked on the item lock
// the test holds, releases the lock and returns the results in op order.
func (e *lpEnv) raceWrites(email string, id int64, ops []logOp, now time.Time) []lpResult {
	e.t.Helper()
	pid, release := holdLock(e.t, e.pool, id)
	chans := make([]chan lpResult, len(ops))
	for i, op := range ops {
		chans[i] = make(chan lpResult, 1)
		go func(ch chan<- lpResult, op logOp) {
			res, outcome, _, err := applyLogWrite(context.Background(), e.be, email, id, op, now)
			ch <- lpResult{res, outcome, err}
		}(chans[i], op)
	}
	waitForLockWaiters(e.t, e.pool, pid, len(ops))
	release()
	out := make([]lpResult, len(ops))
	for i, ch := range chans {
		out[i] = recvWithin(e.t, ch, fmt.Sprintf("write %d", i))
		checkNoDeadlock(e.t, fmt.Sprintf("write %d", i), out[i].err)
	}
	return out
}

func TestPGLogReplayEveryKind(t *testing.T) {
	e := newLP(t)
	const me = "a@t.test"
	cases := []struct {
		name, mode, kind, extra string
		interKind, interExtra   string
	}{
		{"once add", "once", "add", "", "remove", ""},
		{"once remove", "once", "remove", "", "add", ""},
		{"once note", "once", "note", `,"note":"hi"`, "add", ""},
		{"counts delta", "counts", "delta", `,"delta":2`, "delta", `,"delta":7`},
		{"counts set_count", "counts", "set_count", `,"count":4`, "delta", `,"delta":7`},
		{"counts note", "counts", "note", `,"note":"hi"`, "delta", `,"delta":7`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := e.sub(t)
			id := e.item(c.mode, "each", "none", 0, 0, me)
			op := e.op(logNow, c.kind, logToday, c.extra)
			first, outcome := e.applyOp(me, id, op, logNow)
			if outcome != logApplied {
				t.Fatalf("first write outcome %v, want applied", outcome)
			}
			e.applied(me, id, logNow, c.interKind, logToday, c.interExtra)
			state, ops := e.logState(id), len(countOps(t, e.pool, id))

			replay, outcome := e.applyOp(me, id, op, logNow)
			if outcome != logReplayed || !replay.Replayed {
				t.Fatalf("replay outcome %v replayed=%v, want replayed", outcome, replay.Replayed)
			}
			replay.Replayed = false
			if !reflect.DeepEqual(first, replay) {
				t.Fatalf("replay %+v differs from the stored result %+v", replay, first)
			}
			if got := e.logState(id); got != state || len(countOps(t, e.pool, id)) != ops {
				t.Fatalf("a replay changed state: %q -> %q", state, got)
			}

			other := mustOp(t, lpBody(logNow, op.OpID, c.kind, "2026-12-26", c.extra))
			if _, outcome := e.applyOp(me, id, other, logNow); outcome != logPayloadMismatch {
				t.Fatalf("same op id, other payload: outcome %v, want payload mismatch", outcome)
			}
			if got := e.logState(id); got != state || len(countOps(t, e.pool, id)) != ops {
				t.Fatalf("a payload mismatch changed state: %q -> %q", state, got)
			}
		})
	}
}

func TestPGLogConcurrentSameOpAppliesOnce(t *testing.T) {
	e := newLP(t)
	const me = "a@t.test"
	id := e.item("counts", "each", "none", 0, 0, me)
	op := e.op(logNow, "delta", logToday, `,"delta":5`)
	got := e.raceWrites(me, id, []logOp{op, op}, logNow)
	applied, replayed := 0, 0
	for _, r := range got {
		switch r.outcome {
		case logApplied:
			applied++
		case logReplayed:
			replayed++
		default:
			t.Fatalf("outcome %v, want applied or replayed", r.outcome)
		}
		if r.res.Count != 5 {
			t.Fatalf("response count %d, want 5", r.res.Count)
		}
	}
	if applied != 1 || replayed != 1 {
		t.Fatalf("applied %d replayed %d, want 1 and 1", applied, replayed)
	}
	if st := e.logState(id); st != me+"|2026-12-27|5|<null>;" {
		t.Fatalf("state %q, want one write's count of 5", st)
	}
	if n := rowCount(t, e.pool, "applied_ops", id, ""); n != 1 {
		t.Fatalf("%d op rows, want 1", n)
	}
}

func TestPGLogConcurrentDeltasSerialise(t *testing.T) {
	e := newLP(t)
	const me = "a@t.test"
	id := e.item("counts", "each", "none", 0, 0, me)
	ops := []logOp{e.op(logNow, "delta", logToday, `,"delta":2`), e.op(logNow, "delta", logToday, `,"delta":3`)}
	got := e.raceWrites(me, id, ops, logNow)
	counts := map[int]bool{}
	for i, r := range got {
		if r.outcome != logApplied {
			t.Fatalf("write %d outcome %v, want applied", i, r.outcome)
		}
		counts[r.res.Count] = true
	}
	if !counts[5] || len(counts) != 2 {
		t.Fatalf("response counts %v, want the first writer's count and then 5", counts)
	}
	if st := e.logState(id); st != me+"|2026-12-27|5|<null>;" {
		t.Fatalf("state %q, want the sum 5", st)
	}
}

type lpModeResult struct {
	out itemUpdateOutcome
	err error
}

func lpStartLog(ctx context.Context, e *lpEnv, me string, id int64, op logOp) <-chan lpResult {
	ch := make(chan lpResult, 1)
	go func() {
		res, outcome, _, err := applyLogWrite(ctx, e.be, me, id, op, logNow)
		ch <- lpResult{res, outcome, err}
	}()
	return ch
}

func lpStartModeChange(ctx context.Context, e *lpEnv, me string, id int64, in itemInput) <-chan lpModeResult {
	ch := make(chan lpModeResult, 1)
	go func() {
		out, _, err := updateItem(ctx, e.be, me, id, in)
		ch <- lpModeResult{out, err}
	}()
	return ch
}

// TestPGLogFirstLogRacesModeChange: a first log and a mode change race for the item lock; exactly one consistent
// branch must result.
func TestPGLogFirstLogRacesModeChange(t *testing.T) {
	e := newLP(t)
	const me = "a@t.test"
	ctx := context.Background()
	countsIn := itemInput{Name: "Counted", Emoji: "z", Color: 4, Mode: "counts", TargetKind: "none"}
	// Lock queues are FIFO: the statement that waits first gets the lock first, so each order is forced.
	for i := 0; i < 6; i++ {
		logFirst := i < 3
		id := e.item("once", "each", "none", 0, 0, me)
		op := e.op(logNow, "add", logToday, "")
		pid, release := holdLock(t, e.pool, id)
		var wCh <-chan lpResult
		var uCh <-chan lpModeResult
		if logFirst {
			wCh = lpStartLog(ctx, e, me, id, op)
			waitForLockWaiters(t, e.pool, pid, 1)
			uCh = lpStartModeChange(ctx, e, me, id, countsIn)
		} else {
			uCh = lpStartModeChange(ctx, e, me, id, countsIn)
			waitForLockWaiters(t, e.pool, pid, 1)
			wCh = lpStartLog(ctx, e, me, id, op)
		}
		waitForLockWaiters(t, e.pool, pid, 2)
		release()
		w, u := recvWithin(t, wCh, "log write"), recvWithin(t, uCh, "mode change")
		checkNoDeadlock(t, "log write", w.err)
		checkNoDeadlock(t, "mode change", u.err)
		if locked := u.out == itemModeLocked && w.outcome == logApplied; locked != logFirst {
			t.Fatalf("iteration %d (log first %v): mode change %v with log write %v, took the other branch", i, logFirst, u.out, w.outcome)
		}

		var mode string
		if err := e.pool.QueryRow(ctx, "SELECT mode FROM items WHERE id = $1", id).Scan(&mode); err != nil {
			t.Fatal(err)
		}
		logs, ops := rowCount(t, e.pool, "logs", id, ""), rowCount(t, e.pool, "applied_ops", id, "")
		switch {
		case u.out == itemModeLocked && w.outcome == logApplied:
			if mode != "once" || logs != 1 || ops != 1 {
				t.Fatalf("mode_locked branch: mode %q logs %d ops %d, want once 1 1", mode, logs, ops)
			}
		case u.out == itemUpdated && w.outcome == logKindMismatch:
			if mode != "counts" || logs != 0 || ops != 0 {
				t.Fatalf("kind-invalid branch: mode %q logs %d ops %d, want counts 0 0", mode, logs, ops)
			}
		default:
			t.Fatalf("mode change %v with log write %v: inconsistent", u.out, w.outcome)
		}
	}
}

func TestPGLogBoundaries(t *testing.T) {
	e := newLP(t)
	const kir, def = "kir@t.test", "def@t.test"
	// 20:00 UTC is 10:00 on the next day in Kiritimati (UTC+14): its today is 2026-12-28, the default zone's 2026-12-27.
	e.settings(kir, "Pacific/Kiritimati", "monday")
	id := e.item("once", "each", "none", 0, 0, kir, def)
	// The default zone (America/Los_Angeles) rows run at 03:00 UTC on 2026-12-28: its today is still 2026-12-27 (19:00)
	// while UTC is already 2026-12-28, so a UTC fallback would accept 2026-12-29.
	now2 := time.Date(2026, 12, 28, 3, 0, 0, 0, time.UTC)
	cases := []struct {
		name, email, day string
		now, tapped      time.Time
		want             logWriteOutcome
		logGrow          int // expected new logs rows when applied
	}{
		{"zone today+1", kir, "2026-12-29", logNow, logNow, logApplied, 1},
		{"zone today+2", kir, "2026-12-30", logNow, logNow, logFutureDay, 0},
		{"default zone today+1", def, "2026-12-28", now2, now2, logApplied, 1},
		{"default zone today+2", def, "2026-12-29", now2, now2, logFutureDay, 0},
		{"tapped_at now+24h", def, "2026-12-27", now2, now2.Add(24 * time.Hour), logApplied, 1},
		{"tapped_at now+24h+1ns", def, "2026-12-27", now2, now2.Add(24*time.Hour + time.Nanosecond), logFutureTappedAt, 0},
		{"tapped_at now-90d", def, "2026-12-27", now2, now2.Add(-90 * 24 * time.Hour), logApplied, 0}, // already done: add keeps the row
		{"tapped_at now-90d-1ns", def, "2026-12-27", now2, now2.Add(-90*24*time.Hour - time.Nanosecond), logOpExpired, 0},
	}
	for _, c := range cases {
		logs, ops := rowCount(t, e.pool, "logs", id, ""), rowCount(t, e.pool, "applied_ops", id, "")
		before := e.logState(id)
		op := mustOp(t, lpBody(c.tapped, e.nextOpID(), "add", c.day, ""))
		_, outcome := e.applyOp(c.email, id, op, c.now)
		if outcome != c.want {
			t.Fatalf("%s: outcome %v, want %v", c.name, outcome, c.want)
		}
		wantOps, wantLogs := ops, logs
		if c.want == logApplied {
			wantOps, wantLogs = ops+1, logs+c.logGrow
		}
		if n := rowCount(t, e.pool, "applied_ops", id, ""); n != wantOps {
			t.Fatalf("%s: %d op rows, want %d", c.name, n, wantOps)
		}
		if n := rowCount(t, e.pool, "logs", id, ""); n != wantLogs {
			t.Fatalf("%s: %d log rows, want %d", c.name, n, wantLogs)
		}
		if c.want != logApplied {
			if after := e.logState(id); after != before {
				t.Fatalf("%s: a refused write changed the logs: %q -> %q", c.name, before, after)
			}
		}
	}
}

// lpRuleRow is the logState text of the viewer's one row for logToday.
func lpRuleRow(me string, count int, note string) string {
	return fmt.Sprintf("%s|%s|%d|%s;", me, logToday, count, note)
}

type lpStep struct {
	id  int64
	op  logOp
	res logWriteJSON
}

// lpRules runs the row-rule writes and remembers each so it can be replayed.
type lpRules struct {
	e     *lpEnv
	me    string
	steps []lpStep
}

// do applies one write that must apply and checks the response and the stored rows.
func (r *lpRules) do(id int64, kind, extra string, wantCount int, wantDone bool, wantDelta int, wantState string) {
	t := r.e.t
	t.Helper()
	op := r.e.op(logNow, kind, logToday, extra)
	res, outcome := r.e.applyOp(r.me, id, op, logNow)
	if outcome != logApplied {
		t.Fatalf("%s%s: outcome %v, want applied", kind, extra, outcome)
	}
	if res.Count != wantCount || res.Done != wantDone || res.AppliedDelta != wantDelta {
		t.Fatalf("%s%s: count %d done %v applied_delta %d, want %d %v %d", kind, extra, res.Count, res.Done, res.AppliedDelta,
			wantCount, wantDone, wantDelta)
	}
	if st := r.e.logState(id); st != wantState {
		t.Fatalf("%s%s: state %q, want %q", kind, extra, st, wantState)
	}
	r.steps = append(r.steps, lpStep{id, op, res})
}

func lpSeedNine(e *lpEnv, id int64, a, b string) { // a 8 + b 1: all-time 9 together, a 8 / b 1 each
	e.row(id, a, "2026-11-01", 8, "")
	e.row(id, b, "2026-11-02", 1, "")
}

func TestPGLogRowRules(t *testing.T) {
	e := newLP(t)
	const me = "a@t.test"
	once := e.item("once", "each", "none", 0, 0, me)
	counts := e.item("counts", "each", "none", 0, 0, me)
	rr := &lpRules{e: e, me: me}
	do := rr.do
	row := func(count int, note string) string { return lpRuleRow(me, count, note) }

	// A note on a log-free day makes a note-only row that is not done; remove keeps it; clearing it deletes the row.
	do(once, "note", `,"note":"n"`, 0, false, 0, row(0, "n"))
	do(once, "add", "", 1, true, 1, row(1, "n"))
	do(once, "remove", "", 0, false, -1, row(0, "n"))
	do(once, "note", `,"note":null`, 0, false, 0, "")
	// No note: remove deletes the row; remove with no row is a no-op.
	do(once, "add", "", 1, true, 1, row(1, "<null>"))
	do(once, "remove", "", 0, false, -1, "")
	do(once, "remove", "", 0, false, 0, "")
	// Counts: back to zero without a note deletes the row; -1 at 0 is a no-op; clamps at 999.
	do(counts, "delta", `,"delta":5`, 5, true, 5, row(5, "<null>"))
	do(counts, "delta", `,"delta":-5`, 0, false, -5, "")
	do(counts, "delta", `,"delta":-1`, 0, false, 0, "")
	do(counts, "set_count", `,"count":998`, 998, true, 998, row(998, "<null>"))
	do(counts, "delta", `,"delta":5`, 999, true, 1, row(999, "<null>"))
	do(counts, "delta", `,"delta":1`, 999, true, 0, row(999, "<null>"))
	do(counts, "set_count", `,"count":3`, 3, true, -996, row(3, "<null>"))
	do(counts, "set_count", `,"count":0`, 0, false, -3, "")

	// A replay of every write returns its stored applied_delta, whatever the state is by then.
	for i, s := range rr.steps {
		res, outcome := e.applyOp(me, s.id, s.op, logNow)
		if outcome != logReplayed || res.AppliedDelta != s.res.AppliedDelta {
			t.Fatalf("step %d replay: outcome %v applied_delta %d, want replayed %d", i, outcome, res.AppliedDelta, s.res.AppliedDelta)
		}
	}
	// Out-of-range counts are refused before any store call.
	for _, extra := range []string{`,"count":1000`, `,"count":-1`} {
		o := mustObject(t, lpBody(logNow, "x", "set_count", logToday, extra))
		if _, field, ok := parseLogOp(o); ok || field != "count" {
			t.Fatalf("set_count%s: ok %v field %q, want invalid count", extra, ok, field)
		}
	}
}

func TestPGLogRetention(t *testing.T) {
	e := newLP(t)
	const me = "a@t.test" // the address seedAppliedOp uses
	id := e.item("once", "each", "none", 0, 0, me)
	cutoff := logNow.Add(-91 * 24 * time.Hour)
	seedAppliedOp(t, e.pool, id, "keep-plus", cutoff.Add(time.Microsecond))
	seedAppliedOp(t, e.pool, id, "keep-eq", cutoff)
	seedAppliedOp(t, e.pool, id, "gone", cutoff.Add(-time.Microsecond))
	seedAppliedOp(t, e.pool, id, "window", logNow.Add(-30*24*time.Hour))

	// A refusal prunes nothing.
	if _, outcome := e.applyOp(me, id, e.op(logNow, "add", "2026-12-30", ""), logNow); outcome != logFutureDay {
		t.Fatalf("outcome %v, want future_day", outcome)
	}
	if got := countOps(t, e.pool, id); len(got) != 4 {
		t.Fatalf("ops after a refusal: %v, want the 4 seeded", got)
	}
	// An applied write prunes strictly older than the cutoff.
	op := e.op(logNow, "add", logToday, "")
	if _, outcome := e.applyOp(me, id, op, logNow); outcome != logApplied {
		t.Fatalf("outcome %v, want applied", outcome)
	}
	got := countOps(t, e.pool, id)
	if got["gone"] || !got["keep-plus"] || !got["keep-eq"] || !got["window"] || !got[op.OpID] || len(got) != 4 {
		t.Fatalf("ops after the write: %v, want keep-plus keep-eq window and the new op, not gone", got)
	}
	// A replay prunes nothing; the next applied write does.
	seedAppliedOp(t, e.pool, id, "gone2", cutoff.Add(-time.Microsecond))
	if _, outcome := e.applyOp(me, id, op, logNow); outcome != logReplayed {
		t.Fatalf("outcome %v, want replayed", outcome)
	}
	if !countOps(t, e.pool, id)["gone2"] {
		t.Fatal("a replay pruned an expired op row")
	}
	e.applied(me, id, logNow, "remove", logToday, "")
	if countOps(t, e.pool, id)["gone2"] {
		t.Fatal("an applied write left an expired op row")
	}
}

func TestPGLogFlagsAcrossMembers(t *testing.T) {
	e := newLP(t)
	const a, b = "a@t.test", "b@t.test"

	t.Run("together goal", func(t *testing.T) {
		e := e.sub(t)
		id := e.item("counts", "together", "days", 3, 3, a, b)
		r := e.applied(a, id, logNow, "set_count", logToday, `,"count":2`)
		if r.GoalReached || r.DayTotal != 2 {
			t.Fatalf("a: goal %v day_total %d, want false 2", r.GoalReached, r.DayTotal)
		}
		r = e.applied(b, id, logNow, "delta", logToday, `,"delta":1`)
		if !r.GoalReached || r.DayTotal != 3 || r.Count != 1 {
			t.Fatalf("b: goal %v day_total %d count %d, want true 3 1 (combined crosses the goal)", r.GoalReached, r.DayTotal, r.Count)
		}
	})
	t.Run("each goal", func(t *testing.T) {
		e := e.sub(t)
		id := e.item("counts", "each", "days", 3, 3, a, b)
		e.applied(a, id, logNow, "set_count", logToday, `,"count":2`)
		r := e.applied(b, id, logNow, "delta", logToday, `,"delta":1`)
		if r.GoalReached || r.DayTotal != 1 {
			t.Fatalf("b: goal %v day_total %d, want false 1 (only b's own count)", r.GoalReached, r.DayTotal)
		}
		if r = e.applied(a, id, logNow, "delta", logToday, `,"delta":1`); !r.GoalReached {
			t.Fatal("a reaching 3 on its own did not reach the goal")
		}
	})
	t.Run("together milestone", func(t *testing.T) {
		e := e.sub(t)
		id := e.item("counts", "together", "none", 0, 0, a, b)
		lpSeedNine(e, id, a, b)
		r := e.applied(a, id, logNow, "delta", logToday, `,"delta":1`)
		if r.MilestoneReached == nil || *r.MilestoneReached != 10 {
			t.Fatalf("milestone %v, want 10 (9 combined + 1)", r.MilestoneReached)
		}
		if r = e.applied(b, id, logNow, "delta", logToday, `,"delta":1`); r.MilestoneReached != nil {
			t.Fatalf("milestone %v after passing it, want none", *r.MilestoneReached)
		}
	})
	t.Run("each milestone", func(t *testing.T) {
		e := e.sub(t)
		id := e.item("counts", "each", "none", 0, 0, a, b)
		e.row(id, a, "2026-11-01", 9, "")
		e.row(id, b, "2026-11-02", 1, "")
		r := e.applied(a, id, logNow, "delta", logToday, `,"delta":1`)
		if r.MilestoneReached == nil || *r.MilestoneReached != 10 {
			t.Fatalf("milestone %v, want 10 (a's own 9 + 1, b not counted)", r.MilestoneReached)
		}
	})
	for _, c := range []struct{ name, day string }{{"yesterday", "2026-12-26"}, {"tomorrow", "2026-12-28"}} {
		t.Run("backdated never flags "+c.name, func(t *testing.T) {
			e := e.sub(t)
			id := e.item("counts", "together", "days", 1, 1, a, b)
			lpSeedNine(e, id, a, b)
			r := e.applied(a, id, logNow, "delta", c.day, `,"delta":3`)
			if r.GoalReached || r.TargetReached || r.MilestoneReached != nil {
				t.Fatalf("flags %v %v %v on a non-today write, want none", r.GoalReached, r.TargetReached, r.MilestoneReached)
			}
		})
	}
}

// TestPGLogSharedCheckRemove runs a remove on a Together once item against real Postgres: a member who never logged
// clears the day, the un-noted row is deleted and the noted row stays at count 0 (logs_content_check holds).
func TestPGLogSharedCheckRemove(t *testing.T) {
	e := newLP(t)
	const a, b, c = "a@t.test", "b@t.test", "c@t.test"
	id := e.item("once", "together", "none", 0, 0, a, b, c)
	e.row(id, a, logToday, 1, "")
	e.row(id, b, logToday, 1, "kept")
	e.row(id, b, "2026-12-26", 1, "")
	r := e.applied(c, id, logNow, "remove", logToday, "")
	if r.Done || r.Count != 0 || r.DayTotal != 0 || r.AppliedDelta != -1 {
		t.Fatalf("reply = %+v, want done false, count 0, day_total 0, applied_delta -1", r)
	}
	want := "b@t.test|2026-12-26|1|<null>;b@t.test|2026-12-27|0|kept;"
	if got := e.logState(id); got != want {
		t.Fatalf("rows = %q, want %q", got, want)
	}
	if r = e.applied(a, id, logNow, "remove", logToday, ""); r.AppliedDelta != 0 {
		t.Fatalf("remove on a clear day: applied_delta %d, want 0", r.AppliedDelta)
	}
}

func TestPGLogWeekProgress(t *testing.T) {
	e := newLP(t)
	const b = "b@t.test"
	viewers := map[string]string{"monday": "mon@t.test", "sunday": "sun@t.test"}
	for ws, v := range viewers {
		e.settings(v, "America/Los_Angeles", ws)
	}
	// logNow is Sunday 2026-12-27 12:00 in Los Angeles; the offsets move today to each end of each kind of week.
	weeks := []struct {
		weekStart string
		offset    int
		start     string
		atFirst   bool
	}{
		{"monday", -6, "2026-12-21", true},
		{"monday", 0, "2026-12-21", false},
		{"sunday", 0, "2026-12-27", true},
		{"sunday", 6, "2026-12-27", false},
	}
	for _, w := range weeks {
		for _, kind := range []string{"total", "days"} {
			for _, sharing := range []string{"each", "together"} {
				t.Run(fmt.Sprintf("%s week, today %+d, %s, %s", w.weekStart, w.offset, kind, sharing), func(t *testing.T) {
					e := e.sub(t)
					a := viewers[w.weekStart]
					start, _ := ParseDay(w.start)
					end := start.AddDays(6)
					today := start
					other := end
					if !w.atFirst {
						today, other = end, start
					}
					now := logNow.AddDate(0, 0, w.offset)

					// Hand-computed: the target is exactly the progress this write reaches.
					wantProgress := map[string]map[string]int{
						"total": {"each": 5, "together": 9}, "days": {"each": 2, "together": 3},
					}[kind][sharing]
					target, value, goal := wantProgress, wantProgress, 0
					if kind == "days" {
						goal = 2
					}
					id := e.item("counts", sharing, kind, value, goal, a, b)
					e.row(id, a, other.String(), 3, "")
					e.row(id, a, start.AddDays(1).String(), 0, "note")
					e.row(id, b, start.AddDays(3).String(), 4, "")
					e.row(id, a, start.AddDays(-1).String(), 50, "")
					e.row(id, a, end.AddDays(1).String(), 50, "")
					e.row(id, b, start.AddDays(-1).String(), 50, "")

					r := e.applied(a, id, now, "delta", today.String(), `,"delta":2`)
					if r.Week == nil || r.Week.Start != start.String() || r.Week.Progress != wantProgress || r.Week.Target != target {
						t.Fatalf("week %+v, want start %s progress %d target %d", r.Week, start, wantProgress, target)
					}
					if !r.TargetReached {
						t.Fatal("target_reached false on the write that reached the target")
					}
					r = e.applied(a, id, now, "delta", today.String(), `,"delta":1`)
					if r.TargetReached {
						t.Fatal("target_reached fired again after the target was already passed")
					}
				})
			}
		}
	}
}

func TestPGLogPruneDoesNotWaitOnOtherItemsLockedRows(t *testing.T) {
	e := newLP(t)
	const me = "a@t.test"
	ctx := context.Background()
	itemA := e.item("once", "each", "none", 0, 0, me)
	itemB := e.item("once", "each", "none", 0, 0, me)
	for _, op := range []string{"b1", "b2", "b3"} {
		seedAppliedOp(t, e.pool, itemB, op, logNow.Add(-200*24*time.Hour))
	}
	tx, err := e.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var once sync.Once
	rollback := func() { once.Do(func() { _ = tx.Rollback(context.Background()) }) }
	t.Cleanup(rollback)
	if _, err := tx.Exec(ctx, "SELECT op_id FROM applied_ops WHERE item_id = $1 FOR UPDATE", itemB); err != nil {
		t.Fatal(err)
	}

	op := e.op(logNow, "add", logToday, "")
	ch := make(chan lpResult, 1)
	go func() {
		res, outcome, _, err := applyLogWrite(ctx, e.be, me, itemA, op, logNow)
		ch <- lpResult{res, outcome, err}
	}()
	r := recvWithin(t, ch, "the write on item A (it must not wait on item B's locked op rows)")
	checkNoDeadlock(t, "write on item A", r.err)
	if r.outcome != logApplied {
		t.Fatalf("outcome %v, want applied", r.outcome)
	}
	if got := countOps(t, e.pool, itemB); len(got) != 3 {
		t.Fatalf("item B ops %v, want all 3 still present while locked", got)
	}

	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	e.applied(me, itemA, logNow, "remove", logToday, "")
	if got := countOps(t, e.pool, itemB); len(got) != 0 {
		t.Fatalf("item B ops %v, want pruned by the later write", got)
	}
}

func TestPGLogLeaveKeepsOthersAndBlocksReplay(t *testing.T) {
	e := newLP(t)
	const a, b = "a@t.test", "b@t.test"
	id := e.item("counts", "each", "none", 0, 0, a, b)
	opA := e.op(logNow, "delta", logToday, `,"delta":1`)
	opB := e.op(logNow, "delta", logToday, `,"delta":2`)
	if _, outcome := e.applyOp(a, id, opA, logNow); outcome != logApplied {
		t.Fatalf("a: outcome %v", outcome)
	}
	if _, outcome := e.applyOp(b, id, opB, logNow); outcome != logApplied {
		t.Fatalf("b: outcome %v", outcome)
	}
	if deleted, found, err := leaveItem(context.Background(), e.be, a, id); err != nil || deleted || !found {
		t.Fatalf("leaveItem = %v %v %v, want kept and found", deleted, found, err)
	}
	if _, outcome := e.applyOp(a, id, opA, logNow); outcome != logNotFound {
		t.Fatalf("a replay after leaving: outcome %v, want not found", outcome)
	}
	if rowCount(t, e.pool, "logs", id, a) != 0 || rowCount(t, e.pool, "applied_ops", id, a) != 0 {
		t.Fatal("the leaver's rows survived")
	}
	if rowCount(t, e.pool, "logs", id, b) != 1 || rowCount(t, e.pool, "applied_ops", id, b) != 1 {
		t.Fatal("the other member's rows were touched")
	}
	if res, outcome := e.applyOp(b, id, opB, logNow); outcome != logReplayed || res.Count != 2 {
		t.Fatalf("b replay: outcome %v count %d, want replayed 2", outcome, res.Count)
	}
}

func TestPGLogErrorTableOverRouter(t *testing.T) {
	e := newLP(t)
	const other = "other@example.test"
	id := e.item("once", "each", "none", 0, 0, testEmail)
	id2 := e.item("counts", "each", "none", 0, 0, testEmail)
	srv := &Server{Store: e.be, Tx: e.be, Queue: &fakeQueue{}, Jobs: http.NotFoundHandler(), Static: testStatic,
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Auth: fakeAuth.Middleware, EmailOf: fakeAuth.EmailOf,
		Now: func() time.Time { return logNow }}
	hn := &harness{t: t, srv: srv, h: srv.Handler()}
	path := fmt.Sprintf("/api/items/%d/logs", id)
	path2 := fmt.Sprintf("/api/items/%d/logs", id2)
	ok := lpBody(logNow, "t-ok", "add", logToday, "")
	cases := []lpRouterCase{
		{"401", req{method: "POST", path: path, json: true, body: ok, noAuth: true}, 401, "unauthenticated", ""},
		{"403", req{method: "POST", path: path, json: true, body: ok, header: map[string]string{"Origin": "https://evil.test"}}, 403, "cross_site", ""},
		{"404 non-member", req{method: "POST", path: path, json: true, body: ok, header: map[string]string{"X-Test-Email": other}}, 404, "not_found", ""},
		{"404 missing item", req{method: "POST", path: "/api/items/999999/logs", json: true, body: ok}, 404, "not_found", ""},
		{"413", req{method: "POST", path: path, json: true, body: strings.Repeat("x", maxBody+1)}, 413, "too_large", ""},
		{"415", req{method: "POST", path: path, body: ok}, 415, "unsupported_media_type", ""},
		{"400 invalid v", req{method: "POST", path: path, json: true, body: strings.Replace(ok, `"v":1`, `"v":2`, 1)}, 400, "invalid", "v"},
		{"400 invalid kind for mode", req{method: "POST", path: path, json: true, body: lpBody(logNow, "t-k", "delta", logToday, `,"delta":1`)}, 400, "invalid", "kind"},
		{"400 future_day", req{method: "POST", path: path, json: true, body: lpBody(logNow, "t-fd", "add", "2026-12-29", "")}, 400, "future_day", ""},
		{"400 future_tapped_at", req{method: "POST", path: path, json: true, body: lpBody(logNow.Add(24*time.Hour+time.Nanosecond), "t-ft", "add", logToday, "")}, 400, "future_tapped_at", ""},
		{"400 op_expired", req{method: "POST", path: path, json: true, body: lpBody(logNow.Add(-90*24*time.Hour-time.Nanosecond), "t-oe", "add", logToday, "")}, 400, "op_expired", ""},
		{"400 set_count 1000", req{method: "POST", path: path2, json: true, body: lpBody(logNow, "t-c1", "set_count", logToday, `,"count":1000`)}, 400, "invalid", "count"},
		{"400 set_count -1", req{method: "POST", path: path2, json: true, body: lpBody(logNow, "t-c2", "set_count", logToday, `,"count":-1`)}, 400, "invalid", "count"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) { lpCheckRouterCase(t, hn, c) })
	}
	if n := rowCount(t, e.pool, "logs", id, "") + rowCount(t, e.pool, "applied_ops", id, "") +
		rowCount(t, e.pool, "logs", id2, "") + rowCount(t, e.pool, "applied_ops", id2, ""); n != 0 {
		t.Fatalf("%d rows written by refused requests, want 0", n)
	}
	res := ok200(t, hn.do(req{method: "POST", path: path, json: true, body: ok}))
	if !res.Done || res.Replayed {
		t.Fatalf("200 body %+v, want done and not replayed", res)
	}
	// The same op id with another payload is refused as an invalid op_id.
	mismatch := lpRouterCase{"400 payload mismatch", req{method: "POST", path: path, json: true, body: lpBody(logNow, "t-ok", "add", "2026-12-26", "")}, 400, "invalid", "op_id"}
	t.Run(mismatch.name, func(t *testing.T) { lpCheckRouterCase(t, hn, mismatch) })
}

type lpRouterCase struct {
	name   string
	r      req
	status int
	code   string
	field  string
}

func lpCheckRouterCase(t *testing.T, hn *harness, c lpRouterCase) {
	t.Helper()
	rec := hn.do(c.r)
	var got struct{ Error, Field string }
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("body %q: %v", rec.Body.String(), err)
	}
	if rec.Code != c.status || got.Error != c.code || got.Field != c.field {
		t.Fatalf("%d %q, want %d %s field %q", rec.Code, rec.Body.String(), c.status, c.code, c.field)
	}
}
