//go:build integration

package app

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// holdItemLock opens an admin transaction that holds the item's lock and returns its backend pid and a release func
// (rollback, idempotent). Callers start their goroutines, wait for them to queue behind the lock, then commit.
func holdItemLock(t *testing.T, pool *pgxpool.Pool, itemID int64) (tx interface{ Commit(context.Context) error }, pid int32, release func()) {
	t.Helper()
	ctx := context.Background()
	txA, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var once sync.Once
	release = func() { once.Do(func() { _ = txA.Rollback(context.Background()) }) }
	if err := txA.QueryRow(ctx, "SELECT pg_backend_pid()").Scan(&pid); err != nil {
		release()
		t.Fatal(err)
	}
	if _, err := db.New(txA).LockItem(ctx, itemID); err != nil {
		release()
		t.Fatal(err)
	}
	return txA, pid, release
}

func TestPGRemoveMemberDeletesOnlyThatMembersRowsAndCompacts(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	const a, b, invitee = "a@t.test", "b@t.test", "invitee@t.test"
	i1, i2, shared, i4 := seedItem(t, pool, "1"), seedItem(t, pool, "2"), seedItem(t, pool, "shared"), seedItem(t, pool, "4")
	// b's order has gaps and an archived item; the shared item sits in the middle.
	seedMember(t, pool, i1, b, 0, 0, false)
	seedMember(t, pool, i2, b, 3, 0, true)
	seedMember(t, pool, shared, b, 5, 1, false)
	seedMember(t, pool, i4, b, 9, 0, false)
	seedMember(t, pool, shared, a, 2, 0, false)
	seedMember(t, pool, shared, invitee, 0, 2, false)
	seedMember(t, pool, i1, a, 7, 0, false)
	for _, e := range []string{a, b, invitee} {
		seedLogRow(t, pool, shared, e)
		seedOpRow(t, pool, shared, e)
	}
	seedLogRow(t, pool, i1, b) // b's logs on another item stay

	out, rows, err := removeMember(ctx, be, a, shared, b)
	if err != nil || out != memberRemoved {
		t.Fatalf("remove = %v, %v; want memberRemoved", out, err)
	}
	if len(rows) != 2 {
		t.Fatalf("list after remove = %+v, want a and the invitee", rows)
	}
	for _, table := range []string{"item_members", "logs", "applied_ops"} {
		if n := rowCount(t, pool, table, shared, b); n != 0 {
			t.Fatalf("%s rows of the removed member = %d, want 0", table, n)
		}
		for _, e := range []string{a, invitee} {
			if n := rowCount(t, pool, table, shared, e); n != 1 {
				t.Fatalf("%s rows of %s = %d, want 1", table, e, n)
			}
		}
	}
	if n := rowCount(t, pool, "logs", i1, b); n != 1 {
		t.Fatalf("the removed member's logs on another item = %d, want 1", n)
	}
	ids, positions := viewerOrder(t, pool, b)
	if want := []int64{i1, i2, i4}; !slices.Equal(ids, want) || !isZeroToN(positions) {
		t.Fatalf("b's order %v positions %v, want %v at 0..n-1", ids, positions, want)
	}
	aIDs, aPos := viewerOrder(t, pool, a)
	if !slices.Equal(aIDs, []int64{shared, i1}) || !slices.Equal(aPos, []int64{2, 7}) {
		t.Fatalf("the viewer's order changed: %v %v", aIDs, aPos)
	}

	// Removing the pending invitee works the same and keeps the item (a remains).
	if out, _, err := removeMember(ctx, be, a, shared, invitee); err != nil || out != memberRemoved {
		t.Fatalf("remove invitee = %v, %v", out, err)
	}
	if itemRows(t, pool, shared) != 1 || rowCount(t, pool, "logs", shared, a) != 1 {
		t.Fatal("the item or the viewer's rows were touched")
	}
	// A repeat, a stranger's request and a missing item write nothing.
	if out, _, err := removeMember(ctx, be, a, shared, b); err != nil || out != memberNotPresent {
		t.Fatalf("repeat remove = %v, %v; want memberNotPresent", out, err)
	}
	if out, _, err := removeMember(ctx, be, b, shared, a); err != nil || out != removeNotFound {
		t.Fatalf("non-member viewer remove = %v, %v; want removeNotFound", out, err)
	}
	if out, _, err := removeMember(ctx, be, a, shared+1000, b); err != nil || out != removeNotFound {
		t.Fatalf("missing item remove = %v, %v; want removeNotFound", out, err)
	}
	if rowCount(t, pool, "item_members", shared, "") != 1 {
		t.Fatal("a no-op remove changed membership")
	}
}

// TestPGMutualRemoveKeepsExactlyOne: A removes B while B removes A, both queued on the item lock.
func TestPGMutualRemoveKeepsExactlyOne(t *testing.T) {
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
	txA, pid, release := holdItemLock(t, pool, id)
	var wg sync.WaitGroup
	t.Cleanup(func() {
		release()
		wg.Wait()
	})
	outs := make([]removeOutcome, 2)
	errs := make([]error, 2)
	for n := range emails {
		wg.Add(1)
		go func() {
			defer wg.Done()
			outs[n], _, errs[n] = removeMember(ctx, be, emails[n], id, emails[1-n])
		}()
	}
	waitForLockWaiters(t, pool, pid, 2)
	if err := txA.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	wg.Wait()
	for n := range emails {
		checkNoDeadlock(t, fmt.Sprintf("remove %d", n), errs[n])
	}
	removed, notFound := 0, 0
	for _, o := range outs {
		switch o {
		case memberRemoved:
			removed++
		case removeNotFound:
			notFound++
		}
	}
	if removed != 1 || notFound != 1 {
		t.Fatalf("outcomes = %v, want exactly one memberRemoved and one removeNotFound", outs)
	}
	if itemRows(t, pool, id) != 1 {
		t.Fatal("the item was deleted")
	}
	for _, table := range []string{"item_members", "logs", "applied_ops"} {
		if n := rowCount(t, pool, table, id, ""); n != 1 {
			t.Fatalf("%s rows = %d, want exactly the winner's one", table, n)
		}
	}
}

// TestPGRemoveVersusAddOfSameTarget: a remove of B racing an add of B ends with B present once or absent, no error.
func TestPGRemoveVersusAddOfSameTarget(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	const owner, b = "owner@t.test", "b@t.test"
	for n := range 10 {
		id := seedItem(t, pool, fmt.Sprintf("race%d", n))
		seedMember(t, pool, id, owner, 0, 0, false)
		seedMember(t, pool, id, b, 0, 1, false)
		seedLogRow(t, pool, id, b)
		txA, pid, release := holdItemLock(t, pool, id)
		var wg sync.WaitGroup
		var rmErr, addErr error
		var rmOut removeOutcome
		var addOut addOutcome
		wg.Add(2)
		go func() {
			defer wg.Done()
			rmOut, _, rmErr = removeMember(ctx, be, owner, id, b)
		}()
		go func() {
			defer wg.Done()
			addOut, _, addErr = addMember(ctx, be, owner, id, b)
		}()
		waitForLockWaiters(t, pool, pid, 2)
		if err := txA.Commit(ctx); err != nil {
			release()
			t.Fatal(err)
		}
		wg.Wait()
		release()
		checkNoDeadlock(t, "remove", rmErr)
		checkNoDeadlock(t, "add", addErr)
		if rmOut != memberRemoved {
			t.Fatalf("iteration %d: remove = %v, want memberRemoved", n, rmOut)
		}
		if addOut != memberAdded && addOut != memberAlready {
			t.Fatalf("iteration %d: add = %v", n, addOut)
		}
		// memberAdded means the remove ran first (b was gone when the add counted), so b ends present once;
		// memberAlready means the add ran first and the remove then took b out, so b ends absent.
		wantRows := 0
		if addOut == memberAdded {
			wantRows = 1
		}
		if got := rowCount(t, pool, "item_members", id, b); got != wantRows {
			t.Fatalf("iteration %d: add = %v but b has %d membership rows, want %d", n, addOut, got, wantRows)
		}
		// Remove-then-add leaves B present with none of its old logs; add-then-remove leaves B absent. Either way the
		// logs and membership agree: no log without a membership row.
		if rowCount(t, pool, "logs", id, b) != 0 {
			t.Fatalf("iteration %d: b's logs survived the removal", n)
		}
		if rowCount(t, pool, "item_members", id, owner) != 1 || itemRows(t, pool, id) != 1 {
			t.Fatalf("iteration %d: the viewer's row or the item was touched", n)
		}
	}
}

// TestPGRemoveVersusTargetsOwnMove: removing B from an item while B moves another item completes without deadlock
// and leaves B's order at 0..n-1, in both holding orders and under a free race.
func TestPGRemoveVersusTargetsOwnMove(t *testing.T) {
	const owner = "owner@t.test"

	// fixture seeds B with i1..i4 at 0..3 plus the shared item at 4, owned also by the owner.
	fixture := func(t *testing.T, pool *pgxpool.Pool, b string) (i1, i2, i3, i4, shared int64) {
		t.Helper()
		i1, i2, i3, i4 = leaveMoveFixture(t, pool, b)
		shared = seedItem(t, pool, "shared")
		seedMember(t, pool, shared, b, 4, 0, false)
		seedMember(t, pool, shared, owner, 0, 1, false)
		return i1, i2, i3, i4, shared
	}

	t.Run("positions held", func(t *testing.T) {
		be, dbName := newTestDB(t)
		pool := newAdminPool(t, dbName)
		ctx := context.Background()
		const b = "b@t.test"
		i1, i2, i3, i4, shared := fixture(t, pool, b)
		txA, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var once sync.Once
		rollbackA := func() { once.Do(func() { _ = txA.Rollback(context.Background()) }) }
		moveCh := make(chan moveResult, 1)
		rmCh := make(chan removeOutcome, 1)
		errCh := make(chan error, 1)
		var running sync.WaitGroup
		t.Cleanup(func() {
			rollbackA()
			running.Wait()
		})
		var pidA int32
		if err := txA.QueryRow(ctx, "SELECT pg_backend_pid()").Scan(&pidA); err != nil {
			t.Fatal(err)
		}
		if err := db.New(txA).LockViewerPositions(ctx, b); err != nil {
			t.Fatal(err)
		}
		running.Add(2)
		go func() {
			defer running.Done()
			out, _, err := moveItem(ctx, be, b, i3, nil)
			moveCh <- moveResult{out, err}
		}()
		go func() {
			defer running.Done()
			out, _, err := removeMember(ctx, be, owner, shared, b)
			rmCh <- out
			errCh <- err
		}()
		waitForLockWaiters(t, pool, pidA, 2)
		if err := txA.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		mr := recvWithin(t, moveCh, "move")
		rmOut := recvWithin(t, rmCh, "remove")
		checkNoDeadlock(t, "move", mr.err)
		checkNoDeadlock(t, "remove", recvWithin(t, errCh, "remove err"))
		if mr.out != moveDone || rmOut != memberRemoved {
			t.Fatalf("move %v, remove %v; want done, removed", mr.out, rmOut)
		}
		ids, positions := viewerOrder(t, pool, b)
		if want := []int64{i1, i2, i4, i3}; !slices.Equal(ids, want) || !isZeroToN(positions) {
			t.Fatalf("order %v positions %v, want %v at 0..n-1", ids, positions, want)
		}
	})

	t.Run("item lock held", func(t *testing.T) {
		be, dbName := newTestDB(t)
		pool := newAdminPool(t, dbName)
		ctx := context.Background()
		const b = "b@t.test"
		i1, i2, i3, i4, shared := fixture(t, pool, b)
		txA, pidA, release := holdItemLock(t, pool, shared)
		moveCh := make(chan moveResult, 1)
		rmCh := make(chan removeOutcome, 1)
		errCh := make(chan error, 1)
		var running sync.WaitGroup
		t.Cleanup(func() {
			release()
			running.Wait()
		})
		running.Add(2)
		go func() {
			defer running.Done()
			out, _, err := removeMember(ctx, be, owner, shared, b)
			rmCh <- out
			errCh <- err
		}()
		go func() {
			defer running.Done()
			out, _, err := moveItem(ctx, be, b, i3, nil)
			moveCh <- moveResult{out, err}
		}()
		waitForLockWaiters(t, pool, pidA, 1) // the remove, waiting on the item lock
		mr := recvWithin(t, moveCh, "move")  // the move needs no item lock, so it completes first
		checkNoDeadlock(t, "move", mr.err)
		select {
		case <-rmCh:
			t.Fatal("the remove returned before tx A committed")
		default:
		}
		if err := txA.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		rmOut := recvWithin(t, rmCh, "remove")
		checkNoDeadlock(t, "remove", recvWithin(t, errCh, "remove err"))
		if mr.out != moveDone || rmOut != memberRemoved {
			t.Fatalf("move %v, remove %v; want done, removed", mr.out, rmOut)
		}
		ids, positions := viewerOrder(t, pool, b)
		if want := []int64{i1, i2, i4, i3}; !slices.Equal(ids, want) || !isZeroToN(positions) {
			t.Fatalf("order %v positions %v, want %v at 0..n-1", ids, positions, want)
		}
	})

	t.Run("smoke", func(t *testing.T) {
		be, dbName := newTestDB(t)
		pool := newAdminPool(t, dbName)
		ctx := context.Background()
		for n := range 20 {
			who := fmt.Sprintf("smoke%d@t.test", n)
			i1, i2, i3, i4, shared := fixture(t, pool, who)
			start := make(chan struct{})
			var wg sync.WaitGroup
			var mr moveResult
			var rmOut removeOutcome
			var rmErr error
			wg.Add(2)
			go func() {
				defer wg.Done()
				<-start
				mr.out, _, mr.err = moveItem(ctx, be, who, i3, nil)
			}()
			go func() {
				defer wg.Done()
				<-start
				rmOut, _, rmErr = removeMember(ctx, be, owner, shared, who)
			}()
			close(start)
			wg.Wait()
			checkNoDeadlock(t, fmt.Sprintf("iteration %d move", n), mr.err)
			checkNoDeadlock(t, fmt.Sprintf("iteration %d remove", n), rmErr)
			if mr.out != moveDone || rmOut != memberRemoved {
				t.Fatalf("iteration %d: move %v, remove %v", n, mr.out, rmOut)
			}
			ids, positions := viewerOrder(t, pool, who)
			if want := []int64{i1, i2, i4, i3}; !slices.Equal(ids, want) || !isZeroToN(positions) {
				t.Fatalf("iteration %d: order %v positions %v, want %v at 0..n-1", n, ids, positions, want)
			}
		}
	})
}
