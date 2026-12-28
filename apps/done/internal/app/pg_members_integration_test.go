//go:build integration

package app

import (
	"context"
	"fmt"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

// countMemberRows is the number of item_members rows of an item (pending included).
func countMemberRows(t *testing.T, pool *pgxpool.Pool, itemID int64) int {
	t.Helper()
	var n int
	if err := pool.QueryRow(context.Background(), "SELECT count(*) FROM item_members WHERE item_id = $1", itemID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestPGAddMemberAppendsAndStaysPendingUntilRecorded(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()

	first := seedItem(t, pool, "first")
	second := seedItem(t, pool, "second")
	seedMember(t, pool, first, "owner@t.test", 0, 0, false)
	seedMember(t, pool, second, "owner@t.test", 1, 0, false)
	seedMember(t, pool, first, "target@t.test", 4, 0, false) // the target already has an item at position 4

	outcome, rows, err := addMember(ctx, be, "owner@t.test", second, "target@t.test")
	if err != nil || outcome != memberAdded {
		t.Fatalf("add = %v, %v", outcome, err)
	}
	var pending bool
	for _, r := range rows {
		if r.Email == "target@t.test" {
			pending = r.Pending
		}
	}
	if !pending {
		t.Fatalf("target must be pending before RecordMember: %+v", rows)
	}
	var pos int64
	if err := pool.QueryRow(ctx, "SELECT position FROM item_members WHERE item_id = $1 AND email = 'target@t.test'", second).Scan(&pos); err != nil || pos != 5 {
		t.Fatalf("target position = %d, %v; want 5 (the end of their own order)", pos, err)
	}

	for _, e := range []string{"owner@t.test", "target@t.test"} {
		if err := be.RecordMember(ctx, e); err != nil {
			t.Fatal(err)
		}
	}
	outcome, rows, err = addMember(ctx, be, "owner@t.test", second, "target@t.test")
	if err != nil || outcome != memberAlready {
		t.Fatalf("re-add = %v, %v", outcome, err)
	}
	for _, r := range rows {
		if r.Pending {
			t.Fatalf("%s still pending after RecordMember", r.Email)
		}
	}
	if n := countMemberRows(t, pool, second); n != 2 {
		t.Fatalf("rows = %d, want 2 (re-add writes nothing)", n)
	}

	outcome, _, err = addMember(ctx, be, "stranger@t.test", second, "x@t.test")
	if err != nil || outcome != memberNotFound {
		t.Fatalf("non-member add = %v, %v", outcome, err)
	}
}

func TestPGAddMemberCapBoundary(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()

	id := seedItem(t, pool, "team")
	seedMember(t, pool, id, "owner@t.test", 0, 0, false)
	for i := 1; i < maxMembersPerItem-1; i++ { // 19 rows in total, all pending
		seedMember(t, pool, id, fmt.Sprintf("m%02d@t.test", i), 0, i, false)
	}
	outcome, _, err := addMember(ctx, be, "owner@t.test", id, "twentieth@t.test")
	if err != nil || outcome != memberAdded {
		t.Fatalf("20th = %v, %v", outcome, err)
	}
	outcome, _, err = addMember(ctx, be, "owner@t.test", id, "twentyfirst@t.test")
	if err != nil || outcome != memberLimit {
		t.Fatalf("21st = %v, %v", outcome, err)
	}
	if n := countMemberRows(t, pool, id); n != maxMembersPerItem {
		t.Fatalf("rows = %d, want %d", n, maxMembersPerItem)
	}
}

func TestPGAddMemberTargetAtItemCap(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()

	id := seedItem(t, pool, "team")
	seedMember(t, pool, id, "owner@t.test", 0, 0, false)
	if _, err := pool.Exec(ctx, `INSERT INTO items (name) SELECT 'bulk' FROM generate_series(1, $1)`, maxItemsPerPerson); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO item_members (item_id, email, position)
		SELECT i.id, 'full@t.test', i.id FROM items i WHERE i.name = 'bulk'`); err != nil {
		t.Fatal(err)
	}
	outcome, _, err := addMember(ctx, be, "owner@t.test", id, "full@t.test")
	if err != nil || outcome != memberTooManyItems {
		t.Fatalf("add = %v, %v", outcome, err)
	}
	if n := countMemberRows(t, pool, id); n != 1 {
		t.Fatalf("rows = %d, want 1 (nothing written)", n)
	}
}

func TestPGAddMemberConcurrentCapRace(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()

	id := seedItem(t, pool, "team")
	seedMember(t, pool, id, "owner@t.test", 0, 0, false)
	for i := 1; i < maxMembersPerItem-1; i++ { // 19 rows
		seedMember(t, pool, id, fmt.Sprintf("m%02d@t.test", i), 0, i, false)
	}
	// An admin transaction holds the item lock, so both adds are provably inside addMember and blocked on LockItem
	// before either can count; the cap is then decided only by the lock order.
	hold, pid, release := holdItemLock(t, pool, id)
	var (
		wg       sync.WaitGroup
		outcomes = make([]addOutcome, 2)
		errs     = make([]error, 2)
	)
	t.Cleanup(func() {
		release()
		wg.Wait()
	})
	for i, email := range []string{"racer1@t.test", "racer2@t.test"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			outcomes[i], _, errs[i] = addMember(ctx, be, "owner@t.test", id, email)
		}()
	}
	waitForLockWaiters(t, pool, pid, 2)
	if err := hold.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("racer %d: %v", i, err)
		}
	}
	added, limited := 0, 0
	for _, o := range outcomes {
		switch o {
		case memberAdded:
			added++
		case memberLimit:
			limited++
		}
	}
	if added != 1 || limited != 1 {
		t.Fatalf("outcomes = %v, want exactly one added and one memberLimit", outcomes)
	}
	if n := countMemberRows(t, pool, id); n != maxMembersPerItem {
		t.Fatalf("rows = %d, want %d", n, maxMembersPerItem)
	}
}
