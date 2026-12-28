//go:build integration

package app

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// seedLogRow inserts one logs row for the person on the item.
func seedLogRow(t *testing.T, pool *pgxpool.Pool, itemID int64, email string) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), "INSERT INTO logs (item_id, email, day, count) VALUES ($1, $2, date '2026-01-01', 1)", itemID, email); err != nil {
		t.Fatalf("seed log %s: %v", email, err)
	}
}

// seedOpRow inserts one applied_ops row for the person on the item.
func seedOpRow(t *testing.T, pool *pgxpool.Pool, itemID int64, email string) {
	t.Helper()
	q := "INSERT INTO applied_ops (item_id, email, op_id, payload_hash, result) VALUES ($1, $2, 'op1', decode(repeat('00', 32), 'hex'), '{}')"
	if _, err := pool.Exec(context.Background(), q, itemID, email); err != nil {
		t.Fatalf("seed op %s: %v", email, err)
	}
}

// rowCount counts rows of table (a fixed test-side name) for the item; email "" counts every person's rows.
func rowCount(t *testing.T, pool *pgxpool.Pool, table string, itemID int64, email string) int {
	t.Helper()
	var n int
	q := fmt.Sprintf("SELECT count(*) FROM %s WHERE item_id = $1 AND ($2 = '' OR email = $2)", table)
	if err := pool.QueryRow(context.Background(), q, itemID, email).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// itemRows counts the items rows with the id.
func itemRows(t *testing.T, pool *pgxpool.Pool, itemID int64) int {
	t.Helper()
	var n int
	if err := pool.QueryRow(context.Background(), "SELECT count(*) FROM items WHERE id = $1", itemID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestPGLeaveSoloDeletesItemAndEveryChildRow(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	const email = "a@t.test"
	id := seedItem(t, pool, "solo")
	seedMember(t, pool, id, email, 0, 0, false)
	seedLogRow(t, pool, id, email)
	seedOpRow(t, pool, id, email)

	deleted, found, err := leaveItem(ctx, be, email, id)
	if err != nil || !found || !deleted {
		t.Fatalf("leave = deleted %v found %v err %v, want deleted", deleted, found, err)
	}
	if n := itemRows(t, pool, id); n != 0 {
		t.Fatalf("items rows = %d, want 0", n)
	}
	for _, table := range []string{"item_members", "logs", "applied_ops"} {
		if n := rowCount(t, pool, table, id, ""); n != 0 {
			t.Fatalf("%s rows = %d, want 0", table, n)
		}
	}
}

func TestPGLeaveKeepsOtherMembersRowsAndCompactsOrder(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	const a, b = "a@t.test", "b@t.test"
	i1, i2, i3, i4 := seedItem(t, pool, "1"), seedItem(t, pool, "2"), seedItem(t, pool, "shared"), seedItem(t, pool, "4")
	// a's order: i1(0), i2(3, archived), i3(5, the shared item), i4(9); gaps on purpose.
	seedMember(t, pool, i1, a, 0, 0, false)
	seedMember(t, pool, i2, a, 3, 0, true)
	seedMember(t, pool, i3, a, 5, 0, false)
	seedMember(t, pool, i4, a, 9, 0, false)
	seedMember(t, pool, i3, b, 7, 1, false)
	seedMember(t, pool, i1, b, 2, 1, false)
	for _, e := range []string{a, b} {
		seedLogRow(t, pool, i3, e)
		seedOpRow(t, pool, i3, e)
	}
	seedLogRow(t, pool, i1, a) // a's logs on another item stay

	deleted, found, err := leaveItem(ctx, be, a, i3)
	if err != nil || !found || deleted {
		t.Fatalf("leave = deleted %v found %v err %v, want kept", deleted, found, err)
	}
	if itemRows(t, pool, i3) != 1 {
		t.Fatal("the item was deleted while b is still a member")
	}
	for _, table := range []string{"item_members", "logs", "applied_ops"} {
		if n := rowCount(t, pool, table, i3, a); n != 0 {
			t.Fatalf("%s rows of the leaver = %d, want 0", table, n)
		}
		if n := rowCount(t, pool, table, i3, b); n != 1 {
			t.Fatalf("%s rows of the other member = %d, want 1", table, n)
		}
	}
	if n := rowCount(t, pool, "logs", i1, a); n != 1 {
		t.Fatalf("the leaver's logs on another item = %d, want 1", n)
	}
	ids, positions := viewerOrder(t, pool, a)
	if want := []int64{i1, i2, i4}; !slices.Equal(ids, want) || !isZeroToN(positions) {
		t.Fatalf("a's order %v positions %v, want %v at 0..n-1 (archived item included)", ids, positions, want)
	}
	bIDs, bPos := viewerOrder(t, pool, b)
	if !slices.Equal(bIDs, []int64{i1, i3}) || !slices.Equal(bPos, []int64{2, 7}) {
		t.Fatalf("b's order changed: %v %v", bIDs, bPos)
	}

	// A non-member (the leaver again) and a missing item are not found and write nothing.
	if _, found, err := leaveItem(ctx, be, a, i3); err != nil || found {
		t.Fatalf("second leave = found %v err %v, want not found", found, err)
	}
	if _, found, err := leaveItem(ctx, be, a, i4+1000); err != nil || found {
		t.Fatalf("missing item leave = found %v err %v, want not found", found, err)
	}
}

func TestPGLeaveWithOnlyPendingInviteeKeepsTheItem(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	const a, invitee = "a@t.test", "invitee@t.test"
	id := seedItem(t, pool, "invited")
	seedMember(t, pool, id, a, 0, 0, false)
	seedMember(t, pool, id, invitee, 0, 1, false)
	if err := be.RecordMember(ctx, a); err != nil {
		t.Fatal(err)
	}

	deleted, found, err := leaveItem(ctx, be, a, id)
	if err != nil || !found || deleted {
		t.Fatalf("leave = deleted %v found %v err %v, want kept for the invitee", deleted, found, err)
	}
	if err := be.RecordMember(ctx, invitee); err != nil {
		t.Fatal(err)
	}
	list, err := db.New(pool).ListViewerItems(ctx, invitee)
	if err != nil || len(list) != 1 || list[0].ID != id {
		t.Fatalf("the invitee's items after RecordMember = %+v, %v; want the item", list, err)
	}
}

func TestPGConcurrentLeavesLeaveNothingBehind(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	emails := []string{"a@t.test", "b@t.test"}
	id := seedItem(t, pool, "two")
	for n, e := range emails {
		seedMember(t, pool, id, e, 0, n, false)
		seedLogRow(t, pool, id, e)
		seedOpRow(t, pool, id, e)
	}
	// tx A holds the item lock so both leaves are provably in flight and queued on it before either can proceed.
	txA, pidA, rollbackA := holdItemLock(t, pool, id)
	var wg sync.WaitGroup
	t.Cleanup(func() {
		rollbackA()
		wg.Wait()
	})
	errs := make([]error, 2)
	founds := make([]bool, 2)
	deleted := make([]bool, 2)
	for n := range emails {
		wg.Add(1)
		go func() {
			defer wg.Done()
			deleted[n], founds[n], errs[n] = leaveItem(ctx, be, emails[n], id)
		}()
	}
	waitForLockWaiters(t, pool, pidA, 2)
	if err := txA.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	wg.Wait()
	for n := range emails {
		if errs[n] != nil || !founds[n] {
			t.Fatalf("leave %d = found %v err %v", n, founds[n], errs[n])
		}
	}
	if deleted[0] == deleted[1] {
		t.Fatalf("item_deleted = %v and %v, want exactly one true", deleted[0], deleted[1])
	}
	if itemRows(t, pool, id) != 0 {
		t.Fatal("an items row remains")
	}
	for _, table := range []string{"item_members", "logs", "applied_ops"} {
		if n := rowCount(t, pool, table, id, ""); n != 0 {
			t.Fatalf("%s rows = %d, want 0", table, n)
		}
	}
}

// leaveMoveFixture seeds one viewer with four items (i1..i4) at positions 0..3 and returns them.
func leaveMoveFixture(t *testing.T, pool *pgxpool.Pool, viewer string) (i1, i2, i3, i4 int64) {
	t.Helper()
	i1, i2, i3, i4 = seedItem(t, pool, "1"), seedItem(t, pool, "2"), seedItem(t, pool, "3"), seedItem(t, pool, "4")
	for n, id := range []int64{i1, i2, i3, i4} {
		seedMember(t, pool, id, viewer, int64(n), 0, false)
	}
	return i1, i2, i3, i4
}

type leaveResult struct {
	deleted, found bool
	err            error
}

type moveResult struct {
	out moveOutcome
	err error
}

// checkNoDeadlock fails by name on a 40P01 and on any other error.
func checkNoDeadlock(t *testing.T, what string, err error) {
	t.Helper()
	if code, _ := pgCode(err); code == "40P01" {
		t.Fatalf("%s: deadlock detected (40P01): %v", what, err)
	}
	if err != nil {
		t.Fatalf("%s: %v", what, err)
	}
}

// TestPGLeaveVersusSameViewerMove: a viewer's move racing the same viewer's leave completes without deadlock in both
// holding orders and leaves that viewer's order at 0..n-1.
func TestPGLeaveVersusSameViewerMove(t *testing.T) {
	const viewer = "alice@t.test"

	t.Run("positions held", func(t *testing.T) {
		be, dbName := newTestDB(t)
		pool := newAdminPool(t, dbName)
		ctx := context.Background()
		i1, i2, i3, i4 := leaveMoveFixture(t, pool, viewer)

		txA, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var once sync.Once
		rollbackA := func() { once.Do(func() { _ = txA.Rollback(context.Background()) }) }
		moveCh := make(chan moveResult, 1)
		leaveCh := make(chan leaveResult, 1)
		var running sync.WaitGroup
		t.Cleanup(func() {
			rollbackA() // frees any goroutine still waiting, so the wait below ends
			running.Wait()
		})
		var pidA int32
		if err := txA.QueryRow(ctx, "SELECT pg_backend_pid()").Scan(&pidA); err != nil {
			t.Fatal(err)
		}
		if err := db.New(txA).LockViewerPositions(ctx, viewer); err != nil {
			t.Fatal(err)
		}
		running.Add(2)
		go func() {
			defer running.Done()
			out, _, err := moveItem(ctx, be, viewer, i3, nil)
			moveCh <- moveResult{out, err}
		}()
		go func() {
			defer running.Done()
			d, f, err := leaveItem(ctx, be, viewer, i2)
			leaveCh <- leaveResult{d, f, err}
		}()
		waitForLockWaiters(t, pool, pidA, 2)
		if err := txA.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		mr := recvWithin(t, moveCh, "move")
		lr := recvWithin(t, leaveCh, "leave")
		checkNoDeadlock(t, "move", mr.err)
		checkNoDeadlock(t, "leave", lr.err)
		if mr.out != moveDone || !lr.found || !lr.deleted { // the left item is solo, so it is deleted
			t.Fatalf("move %v, leave found %v deleted %v; want done, found, deleted", mr.out, lr.found, lr.deleted)
		}
		ids, positions := viewerOrder(t, pool, viewer)
		if want := []int64{i1, i4, i3}; !slices.Equal(ids, want) || !isZeroToN(positions) {
			t.Fatalf("order %v positions %v, want %v at 0..n-1", ids, positions, want)
		}
	})

	t.Run("item lock held", func(t *testing.T) {
		be, dbName := newTestDB(t)
		pool := newAdminPool(t, dbName)
		ctx := context.Background()
		i1, i2, i3, i4 := leaveMoveFixture(t, pool, viewer)

		txA, pidA, rollbackA := holdItemLock(t, pool, i2)
		moveCh := make(chan moveResult, 1)
		leaveCh := make(chan leaveResult, 1)
		var running sync.WaitGroup
		t.Cleanup(func() {
			rollbackA()
			running.Wait()
		})
		running.Add(2)
		go func() {
			defer running.Done()
			d, f, err := leaveItem(ctx, be, viewer, i2)
			leaveCh <- leaveResult{d, f, err}
		}()
		go func() {
			defer running.Done()
			out, _, err := moveItem(ctx, be, viewer, i3, nil)
			moveCh <- moveResult{out, err}
		}()
		waitForLockWaiters(t, pool, pidA, 1) // the leave, waiting on the item lock
		mr := recvWithin(t, moveCh, "move")  // the move needs no item lock, so it completes first
		checkNoDeadlock(t, "move", mr.err)
		select {
		case lr := <-leaveCh:
			t.Fatalf("the leave returned before tx A committed: %+v", lr)
		default:
		}
		if err := txA.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		lr := recvWithin(t, leaveCh, "leave")
		checkNoDeadlock(t, "leave", lr.err)
		if mr.out != moveDone || !lr.found || !lr.deleted {
			t.Fatalf("move %v, leave found %v deleted %v; want done, found, deleted", mr.out, lr.found, lr.deleted)
		}
		ids, positions := viewerOrder(t, pool, viewer)
		if want := []int64{i1, i4, i3}; !slices.Equal(ids, want) || !isZeroToN(positions) {
			t.Fatalf("order %v positions %v, want %v at 0..n-1", ids, positions, want)
		}
	})

	t.Run("smoke", func(t *testing.T) {
		be, dbName := newTestDB(t)
		pool := newAdminPool(t, dbName)
		ctx := context.Background()
		for n := range 20 {
			who := fmt.Sprintf("smoke%d@t.test", n)
			i1, i2, i3, i4 := leaveMoveFixture(t, pool, who)
			start := make(chan struct{})
			var wg sync.WaitGroup
			var mr moveResult
			var lr leaveResult
			wg.Add(2)
			go func() {
				defer wg.Done()
				<-start
				mr.out, _, mr.err = moveItem(ctx, be, who, i3, nil)
			}()
			go func() {
				defer wg.Done()
				<-start
				lr.deleted, lr.found, lr.err = leaveItem(ctx, be, who, i2)
			}()
			close(start)
			wg.Wait()
			checkNoDeadlock(t, fmt.Sprintf("iteration %d move", n), mr.err)
			checkNoDeadlock(t, fmt.Sprintf("iteration %d leave", n), lr.err)
			if mr.out != moveDone || !lr.found || !lr.deleted {
				t.Fatalf("iteration %d: move %v, leave found %v deleted %v", n, mr.out, lr.found, lr.deleted)
			}
			ids, positions := viewerOrder(t, pool, who)
			if want := []int64{i1, i4, i3}; !slices.Equal(ids, want) || !isZeroToN(positions) {
				t.Fatalf("iteration %d: order %v positions %v, want %v at 0..n-1", n, ids, positions, want)
			}
		}
	})
}

// recvWithin receives one value or fails after 30 s.
func recvWithin[T any](t *testing.T, ch <-chan T, what string) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(30 * time.Second):
		t.Fatalf("%s did not finish within 30s", what)
		panic("unreachable")
	}
}
