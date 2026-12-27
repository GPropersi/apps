//go:build integration

package app

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

func TestPGHasLogs(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()

	none := seedItem(t, pool, "none")
	counted := seedItem(t, pool, "counted")
	noteOnly := seedItem(t, pool, "note-only")
	for _, id := range []int64{none, counted, noteOnly} {
		seedMember(t, pool, id, "alice@t.test", 100-id, 0, false) // descending positions: order is by position, not id
	}
	// bob owns a separate item with no logs and is not a member of the others.
	bobs := seedItem(t, pool, "bobs")
	seedMember(t, pool, bobs, "bob@t.test", 1, 0, false)
	if _, err := pool.Exec(ctx, "INSERT INTO logs (item_id, email, day, count) VALUES ($1, 'alice@t.test', '2026-03-01', 2)", counted); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "INSERT INTO logs (item_id, email, day, count, note) VALUES ($1, 'alice@t.test', '2026-03-01', 0, 'x')", noteOnly); err != nil {
		t.Fatal(err)
	}

	for name, c := range map[string]struct {
		id   int64
		want bool
	}{"no rows": {none, false}, "counted row": {counted, true}, "note-only row": {noteOnly, true}} {
		row, err := be.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: c.id, ViewerEmail: "alice@t.test"})
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if row.HasLogs != c.want {
			t.Errorf("%s: GetViewerItem.HasLogs = %v, want %v", name, row.HasLogs, c.want)
		}
		got, err := be.ItemHasLogs(ctx, c.id)
		if err != nil || got != c.want {
			t.Errorf("%s: ItemHasLogs = %v, %v; want %v", name, got, err, c.want)
		}
	}

	list, err := be.ListViewerItems(ctx, "alice@t.test")
	if err != nil || len(list) != 3 {
		t.Fatalf("ListViewerItems = %+v, %v", list, err)
	}
	if list[0].ID != noteOnly || list[1].ID != counted || list[2].ID != none {
		t.Errorf("list order = %d,%d,%d, want %d,%d,%d (by position)", list[0].ID, list[1].ID, list[2].ID, noteOnly, counted, none)
	}
	for _, row := range list {
		want := row.ID != none
		if row.HasLogs != want {
			t.Errorf("list item %d HasLogs = %v, want %v", row.ID, row.HasLogs, want)
		}
	}

	// A non-member reads nothing of an item that has logs.
	if _, err := be.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: counted, ViewerEmail: "bob@t.test"}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("non-member GetViewerItem err = %v, want ErrNoRows", err)
	}
	bobList, err := be.ListViewerItems(ctx, "bob@t.test")
	if err != nil || len(bobList) != 1 || bobList[0].ID != bobs || bobList[0].HasLogs {
		t.Fatalf("bob ListViewerItems = %+v, %v", bobList, err)
	}
}

// TestPGCreateItem runs the create transaction sequence: one items row, one item_members row for the creator at
// MAX + 1 of their own positions (0 for their first), sharing_mode each, and the cap refuses with nothing stored.
func TestPGCreateItem(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	in := itemInput{Name: "Walk", Emoji: "x", Color: 2, Mode: "once", TargetKind: "none"}

	first, err := createItem(ctx, be, "alice@t.test", in)
	if err != nil || first.Position != 0 || first.SharingMode != "each" || first.HasLogs || first.ArchivedAt.Valid {
		t.Fatalf("first create = %+v, %v; want position 0, each, no logs, not archived", first, err)
	}
	// bob's rows do not move alice's next position; alice's own highest position does.
	other := seedItem(t, pool, "bobs")
	seedMember(t, pool, other, "bob@t.test", 40, 0, false)
	seeded := seedItem(t, pool, "seeded")
	seedMember(t, pool, seeded, "alice@t.test", 9, 0, false)
	next, err := createItem(ctx, be, "alice@t.test", in)
	if err != nil || next.Position != 10 {
		t.Fatalf("next create = %+v, %v; want position 10", next, err)
	}
	var members int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM item_members WHERE item_id = $1", next.ID).Scan(&members); err != nil || members != 1 {
		t.Fatalf("members of the new item = %d, %v; want 1", members, err)
	}

	// The cap: 500 memberships make the next create fail before any insert.
	if _, err := pool.Exec(ctx, `INSERT INTO items (name) SELECT 'bulk' FROM generate_series(1, 500)`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO item_members (item_id, email, position)
		SELECT id, 'carol@t.test', id FROM items WHERE name = 'bulk'`); err != nil {
		t.Fatal(err)
	}
	var itemsBefore int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM items").Scan(&itemsBefore); err != nil {
		t.Fatal(err)
	}
	if _, err := createItem(ctx, be, "carol@t.test", in); !errors.Is(err, errTooManyItems) {
		t.Fatalf("501st create err = %v, want errTooManyItems", err)
	}
	var itemsAfter int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM items").Scan(&itemsAfter); err != nil || itemsAfter != itemsBefore {
		t.Fatalf("items %d -> %d after a refused create, %v", itemsBefore, itemsAfter, err)
	}
}

// TestPGUpdateItemModeLock runs updateItem, the handler's own transaction body, on real Postgres.
func TestPGUpdateItemModeLock(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	const email = "a@t.test"
	onceIn := itemInput{Name: "Renamed", Emoji: "y", Color: 3, Mode: "once", TargetKind: "none"}
	countsIn := itemInput{Name: "Counted", Emoji: "z", Color: 4, Mode: "counts", TargetKind: "none"}

	setup := func(name string) int64 {
		id := seedItem(t, pool, name)
		seedMember(t, pool, id, email, 0, 0, false)
		return id
	}
	free, counted, noteOnly := setup("free"), setup("counted"), setup("note-only")
	if _, err := pool.Exec(ctx, "INSERT INTO logs (item_id, email, day, count) VALUES ($1, $2, '2026-03-01', 2)", counted, email); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "INSERT INTO logs (item_id, email, day, count, note) VALUES ($1, $2, '2026-03-01', 0, 'x')", noteOnly, email); err != nil {
		t.Fatal(err)
	}
	mode := func(id int64) string {
		var m string
		if err := pool.QueryRow(ctx, "SELECT mode FROM items WHERE id = $1", id).Scan(&m); err != nil {
			t.Fatal(err)
		}
		return m
	}

	// A mode change on a log-free item succeeds and the answer is the stored item.
	out, row, err := updateItem(ctx, be, email, free, countsIn)
	if err != nil || out != itemUpdated || row.Mode != "counts" || row.Name != "Counted" || mode(free) != "counts" {
		t.Fatalf("mode change without logs = %v %+v %v, want updated", out, row, err)
	}
	// With a counted row, and with only a note-only row, the mode is locked and nothing changes.
	for name, id := range map[string]int64{"counted": counted, "note-only": noteOnly} {
		out, _, err := updateItem(ctx, be, email, id, countsIn)
		if err != nil || out != itemModeLocked || mode(id) != "once" {
			t.Fatalf("%s: mode change = %v %v, stored mode %q; want mode locked", name, out, err, mode(id))
		}
		var stored string
		if err := pool.QueryRow(ctx, "SELECT name FROM items WHERE id = $1", id).Scan(&stored); err != nil || stored != name {
			t.Fatalf("%s: name = %q, %v; a locked update must change nothing", name, stored, err)
		}
		// Keeping the mode with logs present succeeds.
		out, row, err = updateItem(ctx, be, email, id, onceIn)
		if err != nil || out != itemUpdated || row.Name != "Renamed" || !row.HasLogs {
			t.Fatalf("%s: same-mode update = %v %+v %v, want updated with has_logs", name, out, row, err)
		}
	}
	// A non-member and a missing item are not found.
	if out, _, err := updateItem(ctx, be, "b@t.test", free, onceIn); err != nil || out != itemNotFound {
		t.Fatalf("non-member = %v %v, want not found", out, err)
	}
	if out, _, err := updateItem(ctx, be, email, free+1000, onceIn); err != nil || out != itemNotFound {
		t.Fatalf("missing = %v %v, want not found", out, err)
	}
}

// TestPGUpdateItemSeesLogCommittedUnderTheLock: tx A takes the item lock and inserts a log row; a mode change blocks
// on the lock, and once A commits it sees the row and answers mode locked.
func TestPGUpdateItemSeesLogCommittedUnderTheLock(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	const email = "a@t.test"
	id := seedItem(t, pool, "x")
	seedMember(t, pool, id, email, 0, 0, false)

	txA, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// A failing assertion must not leave tx A holding a connection (pool.Close would wait for it).
	var rollbackOnce sync.Once
	rollbackA := func() { rollbackOnce.Do(func() { _ = txA.Rollback(context.Background()) }) }
	type result struct {
		out itemUpdateOutcome
		err error
	}
	resCh := make(chan result, 1)
	started := false
	t.Cleanup(func() {
		rollbackA() // releases the lock, so a still-blocked update finishes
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
	if _, err := db.New(txA).LockItem(ctx, id); err != nil {
		t.Fatal(err)
	}
	if _, err := txA.Exec(ctx, "INSERT INTO logs (item_id, email, day, count) VALUES ($1, $2, '2026-03-01', 1)", id, email); err != nil {
		t.Fatal(err)
	}

	started = true
	go func() {
		out, _, err := updateItem(ctx, be, email, id, itemInput{Name: "Changed", Emoji: "x", Color: 0, Mode: "counts", TargetKind: "none"})
		resCh <- result{out, err}
	}()
	waitForLockWaiter(t, pool, pidA)
	select {
	case r := <-resCh:
		t.Fatalf("update returned before tx A committed: %+v", r)
	default:
	}
	if err := txA.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case r := <-resCh:
		if r.err != nil || r.out != itemModeLocked {
			t.Fatalf("update after A's commit = %v, %v; want mode locked", r.out, r.err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("update did not finish after tx A committed")
	}
	var m, name string
	if err := pool.QueryRow(ctx, "SELECT mode, name FROM items WHERE id = $1", id).Scan(&m, &name); err != nil || m != "once" || name != "x" {
		t.Fatalf("stored mode %q name %q, %v; want once and x (nothing written)", m, name, err)
	}
}
