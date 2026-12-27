//go:build integration

package app

import (
	"context"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// viewerOrder reads one person's item ids by (position, item_id), with the positions, straight from the table.
func viewerOrder(t *testing.T, pool *pgxpool.Pool, email string) (ids, positions []int64) {
	t.Helper()
	rows, err := pool.Query(context.Background(), "SELECT item_id, position FROM item_members WHERE email = $1 ORDER BY position, item_id", email)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var id, pos int64
		if err := rows.Scan(&id, &pos); err != nil {
			t.Fatal(err)
		}
		ids, positions = append(ids, id), append(positions, pos)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return ids, positions
}

func isZeroToN(positions []int64) bool {
	for i, p := range positions {
		if p != int64(i) {
			return false
		}
	}
	return true
}

// TestPGArchiveIsPerMember: archive by one member leaves the other member's row untouched; re-archive keeps the first
// timestamp; restore clears it; position never changes.
func TestPGArchiveIsPerMember(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	id := seedItem(t, pool, "shared")
	seedMember(t, pool, id, "a@t.test", 4, 0, false)
	seedMember(t, pool, id, "b@t.test", 9, 1, false)
	archivedAt := func(email string) (set bool, at time.Time) {
		var ts *time.Time
		if err := pool.QueryRow(ctx, "SELECT archived_at FROM item_members WHERE item_id = $1 AND email = $2", id, email).Scan(&ts); err != nil {
			t.Fatal(err)
		}
		if ts == nil {
			return false, time.Time{}
		}
		return true, *ts
	}
	pos := func(email string) int64 {
		var p int64
		if err := pool.QueryRow(ctx, "SELECT position FROM item_members WHERE item_id = $1 AND email = $2", id, email).Scan(&p); err != nil {
			t.Fatal(err)
		}
		return p
	}

	row, found, err := archiveItem(ctx, be, "a@t.test", id, true)
	if err != nil || !found || !row.ArchivedAt.Valid {
		t.Fatalf("archive = %+v %v %v", row, found, err)
	}
	first, firstAt := archivedAt("a@t.test")
	if !first {
		t.Fatal("a's row is not archived")
	}
	if set, _ := archivedAt("b@t.test"); set || pos("b@t.test") != 9 {
		t.Fatalf("b's row changed: archived %v position %d", set, pos("b@t.test"))
	}
	if _, found, err := archiveItem(ctx, be, "a@t.test", id, true); err != nil || !found {
		t.Fatalf("re-archive = %v %v", found, err)
	}
	if _, again := archivedAt("a@t.test"); !again.Equal(firstAt) {
		t.Fatalf("re-archive moved archived_at %v -> %v", firstAt, again)
	}
	if pos("a@t.test") != 4 {
		t.Fatalf("archive changed position to %d", pos("a@t.test"))
	}
	row, found, err = archiveItem(ctx, be, "a@t.test", id, false)
	if err != nil || !found || row.ArchivedAt.Valid {
		t.Fatalf("restore = %+v %v %v", row, found, err)
	}
	if set, _ := archivedAt("a@t.test"); set {
		t.Fatal("restore left archived_at set")
	}
	if _, found, err := archiveItem(ctx, be, "c@t.test", id, true); err != nil || found {
		t.Fatalf("non-member archive = %v %v, want not found", found, err)
	}
}

// TestPGMoveRewritesOnlyViewerRows: tied and gapped positions become 0..n-1 in (position, item_id) order with the moved
// item before before_id, and another member's positions stay as they were.
func TestPGMoveRewritesOnlyViewerRows(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	i1, i2, i3, i4 := seedItem(t, pool, "1"), seedItem(t, pool, "2"), seedItem(t, pool, "3"), seedItem(t, pool, "4")
	// alice: i1 and i2 tie at 0, i3 is at 5 (a gap), i4 is archived at 6.
	seedMember(t, pool, i1, "alice@t.test", 0, 0, false)
	seedMember(t, pool, i2, "alice@t.test", 0, 0, false)
	seedMember(t, pool, i3, "alice@t.test", 5, 0, false)
	seedMember(t, pool, i4, "alice@t.test", 6, 0, true)
	seedMember(t, pool, i1, "bob@t.test", 30, 0, false)
	seedMember(t, pool, i3, "bob@t.test", 10, 0, false)

	out, list, err := moveItem(ctx, be, "alice@t.test", i3, &i1)
	if err != nil || out != moveDone {
		t.Fatalf("move = %v %v", out, err)
	}
	ids, positions := viewerOrder(t, pool, "alice@t.test")
	if want := []int64{i3, i1, i2, i4}; !slices.Equal(ids, want) || !isZeroToN(positions) {
		t.Fatalf("alice order %v positions %v, want %v and 0..n-1", ids, positions, want)
	}
	if len(list) != 4 || list[0].ID != i3 || !list[3].ArchivedAt.Valid {
		t.Fatalf("answer list = %+v, want the full list with the archived item in its slot", list)
	}
	bIDs, bPos := viewerOrder(t, pool, "bob@t.test")
	if !slices.Equal(bIDs, []int64{i3, i1}) || !slices.Equal(bPos, []int64{10, 30}) {
		t.Fatalf("bob's rows changed: %v %v", bIDs, bPos)
	}
	// To the end, a stale before_id and a non-member.
	if out, _, err := moveItem(ctx, be, "alice@t.test", i3, nil); err != nil || out != moveDone {
		t.Fatalf("move to end = %v %v", out, err)
	}
	if ids, _ := viewerOrder(t, pool, "alice@t.test"); !slices.Equal(ids, []int64{i1, i2, i4, i3}) {
		t.Fatalf("after move to end: %v", ids)
	}
	gone := i4 + 1000
	if out, _, err := moveItem(ctx, be, "alice@t.test", i1, &gone); err != nil || out != moveStale {
		t.Fatalf("stale move = %v %v", out, err)
	}
	if out, _, err := moveItem(ctx, be, "bob@t.test", i2, nil); err != nil || out != moveNotFound {
		t.Fatalf("non-member move = %v %v", out, err)
	}
}

// TestPGMoveReadsOrderAfterLocks: tx A (admin pool) holds the viewer's rows locked and moves; the backend's move waits on
// the lock and, once A commits, is computed from A's committed order, so the result holds both moves' effects.
func TestPGMoveReadsOrderAfterLocks(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	const email = "alice@t.test"
	i1, i2, i3 := seedItem(t, pool, "1"), seedItem(t, pool, "2"), seedItem(t, pool, "3")
	for n, id := range []int64{i1, i2, i3} {
		seedMember(t, pool, id, email, int64(n), 0, false)
	}

	txA, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var rollbackOnce sync.Once
	rollbackA := func() { rollbackOnce.Do(func() { _ = txA.Rollback(context.Background()) }) }
	type result struct {
		out moveOutcome
		err error
	}
	resCh := make(chan result, 1)
	started := false
	t.Cleanup(func() {
		rollbackA()
		if started {
			select {
			case <-resCh:
			case <-time.After(30 * time.Second):
			}
		}
	})

	var pidA int32
	if err := txA.QueryRow(ctx, "SELECT pg_backend_pid()").Scan(&pidA); err != nil {
		t.Fatal(err)
	}
	qa := db.New(txA)
	if err := qa.LockViewerPositions(ctx, email); err != nil {
		t.Fatal(err)
	}
	// A moves i3 before i1: [i3, i1, i2], not yet committed.
	if err := qa.SetViewerPositions(ctx, db.SetViewerPositionsParams{Email: email, ItemIds: []int64{i3, i1, i2}}); err != nil {
		t.Fatal(err)
	}

	started = true
	go func() {
		out, _, err := moveItem(ctx, be, email, i1, nil) // i1 to the end
		resCh <- result{out, err}
	}()
	waitForLockWaiter(t, pool, pidA)
	select {
	case r := <-resCh:
		t.Fatalf("the move returned before tx A committed: %+v", r)
	default:
	}
	if err := txA.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case r := <-resCh:
		if r.err != nil || r.out != moveDone {
			t.Fatalf("move after A's commit = %v %v", r.out, r.err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the move did not finish after tx A committed")
	}
	ids, positions := viewerOrder(t, pool, email)
	if want := []int64{i3, i2, i1}; !slices.Equal(ids, want) || !isZeroToN(positions) {
		t.Fatalf("order %v positions %v, want %v (A's move, then i1 to the end)", ids, positions, want)
	}
}

// TestPGConcurrentMovesSmoke: two simultaneous moves by one viewer both commit and leave a consistent 0..n-1 order.
func TestPGConcurrentMovesSmoke(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	const email = "alice@t.test"
	var all []int64
	for n := 0; n < 5; n++ {
		id := seedItem(t, pool, "x")
		seedMember(t, pool, id, email, int64(n), 0, false)
		all = append(all, id)
	}
	var wg sync.WaitGroup
	errs := make([]error, 2)
	outs := make([]moveOutcome, 2)
	for n := range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			outs[n], _, errs[n] = moveItem(ctx, be, email, all[n], nil)
		}()
	}
	wg.Wait()
	for n := range 2 {
		if errs[n] != nil || outs[n] != moveDone {
			t.Fatalf("move %d = %v %v", n, outs[n], errs[n])
		}
	}
	ids, positions := viewerOrder(t, pool, email)
	got := slices.Clone(ids)
	slices.Sort(got)
	if !slices.Equal(got, all) || !isZeroToN(positions) {
		t.Fatalf("order %v positions %v, want a permutation of %v at 0..n-1", ids, positions, all)
	}
}
