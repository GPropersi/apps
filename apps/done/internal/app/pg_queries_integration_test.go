//go:build integration

package app

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// seedItem inserts an item and returns its id.
func seedItem(t *testing.T, pool *pgxpool.Pool, name string) int64 {
	t.Helper()
	var id int64
	if err := pool.QueryRow(context.Background(), "INSERT INTO items (name) VALUES ($1) RETURNING id", name).Scan(&id); err != nil {
		t.Fatalf("seed item %s: %v", name, err)
	}
	return id
}

// seedMember inserts an item_members row with an explicit position and joined_at offset (seconds after a fixed epoch).
func seedMember(t *testing.T, pool *pgxpool.Pool, itemID int64, email string, position int64, joinedSec int, archived bool) {
	t.Helper()
	q := `INSERT INTO item_members (item_id, email, position, joined_at, archived_at)
	      VALUES ($1, $2, $3, timestamptz '2026-01-01 00:00:00+00' + make_interval(secs => $4),
	              CASE WHEN $5 THEN timestamptz '2026-02-01 00:00:00+00' END)`
	if _, err := pool.Exec(context.Background(), q, itemID, email, position, joinedSec, archived); err != nil {
		t.Fatalf("seed member %s: %v", email, err)
	}
}

func TestPGLoadSettingsMatchesColumnDefaults(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()

	got, isDefault, err := loadSettings(ctx, be, "new@t.test")
	if err != nil {
		t.Fatal(err)
	}
	if got != defaultSettings("new@t.test") {
		t.Fatalf("no-row loadSettings = %+v, want defaults", got)
	}
	if !isDefault {
		t.Fatal("no-row loadSettings is_default = false, want true")
	}

	if _, err := pool.Exec(ctx, "INSERT INTO user_settings (email) VALUES ($1)", "new@t.test"); err != nil {
		t.Fatal(err)
	}
	stored, isDefault, err := loadSettings(ctx, be, "new@t.test")
	if err != nil {
		t.Fatal(err)
	}
	if !isDefault {
		t.Fatal("admin-inserted row is_default = false, want true")
	}
	if !stored.UpdatedAt.Valid {
		t.Fatalf("stored row has no updated_at")
	}
	stored.UpdatedAt = got.UpdatedAt // excluded from the comparison
	if stored != got {
		t.Fatalf("column defaults %+v differ from Go defaults %+v", stored, got)
	}

	if _, err := pool.Exec(ctx, "UPDATE user_settings SET time_zone_confirmed = true WHERE email = $1", "new@t.test"); err != nil {
		t.Fatal(err)
	}
	_, isDefault, err = loadSettings(ctx, be, "new@t.test")
	if err != nil {
		t.Fatal(err)
	}
	if isDefault {
		t.Fatal("confirmed row is_default = true, want false")
	}
}

func TestPGViewerItemVisibility(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()

	shared := seedItem(t, pool, "shared")
	other := seedItem(t, pool, "mine-only-bob")
	seedMember(t, pool, shared, "alice@t.test", 5, 0, false)
	seedMember(t, pool, shared, "bob@t.test", 2, 1, true)
	seedMember(t, pool, other, "bob@t.test", 1, 0, false)

	// A member gets the item with their own position and archive state.
	a, err := be.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: shared, ViewerEmail: "alice@t.test"})
	if err != nil {
		t.Fatal(err)
	}
	if a.Position != 5 || a.ArchivedAt.Valid || a.Name != "shared" {
		t.Fatalf("alice sees %+v", a)
	}
	b, err := be.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: shared, ViewerEmail: "bob@t.test"})
	if err != nil {
		t.Fatal(err)
	}
	if b.Position != 2 || !b.ArchivedAt.Valid {
		t.Fatalf("bob sees %+v", b)
	}

	// A non-member (alice is a member of "shared" only) reads nothing of "other", though she owns another item.
	if _, err := be.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: other, ViewerEmail: "alice@t.test"}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("non-member GetViewerItem err = %v, want ErrNoRows", err)
	}
	if _, err := be.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: shared, ViewerEmail: "carol@t.test"}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("stranger GetViewerItem err = %v, want ErrNoRows", err)
	}
	if _, err := be.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: shared + 1000, ViewerEmail: "alice@t.test"}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("nonexistent item GetViewerItem err = %v, want ErrNoRows", err)
	}
	list, err := be.ListViewerItems(ctx, "carol@t.test")
	if err != nil || len(list) != 0 {
		t.Fatalf("stranger ListViewerItems = %v, %v; want empty", list, err)
	}
	aliceList, err := be.ListViewerItems(ctx, "alice@t.test")
	if err != nil || len(aliceList) != 1 || aliceList[0].ID != shared {
		t.Fatalf("alice ListViewerItems = %+v, %v", aliceList, err)
	}

	// Order by position, then item_id: bob has other (pos 1) before shared (pos 2).
	bobList, err := be.ListViewerItems(ctx, "bob@t.test")
	if err != nil || len(bobList) != 2 || bobList[0].ID != other || bobList[1].ID != shared {
		t.Fatalf("bob ListViewerItems = %+v, %v", bobList, err)
	}
	if bobList[1].Position != 2 || !bobList[1].ArchivedAt.Valid || bobList[0].ArchivedAt.Valid {
		t.Fatalf("bob list per-viewer values wrong: %+v", bobList)
	}
	// Equal positions tie-break by item_id.
	tie1 := seedItem(t, pool, "tie1")
	tie2 := seedItem(t, pool, "tie2")
	seedMember(t, pool, tie2, "dan@t.test", 0, 0, false)
	seedMember(t, pool, tie1, "dan@t.test", 0, 0, false)
	danList, err := be.ListViewerItems(ctx, "dan@t.test")
	if err != nil || len(danList) != 2 || danList[0].ID != tie1 || danList[1].ID != tie2 {
		t.Fatalf("dan ListViewerItems = %+v, %v", danList, err)
	}
}

func TestPGIsItemMember(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	id := seedItem(t, pool, "x")
	seedMember(t, pool, id, "a@t.test", 0, 0, false)
	for email, want := range map[string]bool{"a@t.test": true, "b@t.test": false} {
		got, err := be.IsItemMember(ctx, db.IsItemMemberParams{ItemID: id, Email: email})
		if err != nil || got != want {
			t.Fatalf("IsItemMember(%s) = %v, %v; want %v", email, got, err, want)
		}
	}
}

func TestPGListItemMembers(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()

	id := seedItem(t, pool, "team")
	// Insert order differs from joined_at order; zed and amy share joined_at 20 (email tiebreak: amy first).
	seedMember(t, pool, id, "late@t.test", 0, 30, false)
	seedMember(t, pool, id, "zed@t.test", 0, 20, false)
	seedMember(t, pool, id, "first@t.test", 0, 10, false)
	seedMember(t, pool, id, "amy@t.test", 0, 20, false)
	for _, e := range []string{"first@t.test", "late@t.test", "amy@t.test"} {
		if err := be.RecordMember(ctx, e); err != nil {
			t.Fatal(err)
		}
	}

	rows, err := be.ListItemMembers(ctx, db.ListItemMembersParams{ItemID: id, ViewerEmail: "first@t.test"})
	if err != nil {
		t.Fatal(err)
	}
	wantOrder := []string{"first@t.test", "amy@t.test", "zed@t.test", "late@t.test"}
	if len(rows) != len(wantOrder) {
		t.Fatalf("rows = %+v", rows)
	}
	for i, e := range wantOrder {
		if rows[i].Email != e {
			t.Fatalf("row %d = %s, want %s (rows %+v)", i, rows[i].Email, e, rows)
		}
	}
	wantPending := map[string]bool{"zed@t.test": true, "first@t.test": false, "late@t.test": false, "amy@t.test": false}
	for _, r := range rows {
		if r.Pending != wantPending[r.Email] {
			t.Fatalf("%s pending = %v", r.Email, r.Pending)
		}
	}
	// After RecordMember the pending flag flips.
	if err := be.RecordMember(ctx, "zed@t.test"); err != nil {
		t.Fatal(err)
	}
	rows, err = be.ListItemMembers(ctx, db.ListItemMembersParams{ItemID: id, ViewerEmail: "late@t.test"})
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rows {
		if r.Pending {
			t.Fatalf("%s still pending after RecordMember", r.Email)
		}
	}

	// A non-member viewer gets nothing, including one who owns another item.
	otherItem := seedItem(t, pool, "elsewhere")
	seedMember(t, pool, otherItem, "outsider@t.test", 0, 0, false)
	for _, viewer := range []string{"outsider@t.test", "nobody@t.test"} {
		rows, err := be.ListItemMembers(ctx, db.ListItemMembersParams{ItemID: id, ViewerEmail: viewer})
		if err != nil || len(rows) != 0 {
			t.Fatalf("viewer %s got %+v, %v; want none", viewer, rows, err)
		}
	}
}

func TestPGCounts(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()

	i1 := seedItem(t, pool, "one")
	i2 := seedItem(t, pool, "two")
	i3 := seedItem(t, pool, "three")
	seedMember(t, pool, i1, "a@t.test", 0, 0, false)
	seedMember(t, pool, i2, "a@t.test", 0, 0, true) // archived still counts
	seedMember(t, pool, i3, "a@t.test", 0, 0, false)
	seedMember(t, pool, i1, "b@t.test", 0, 0, false) // pending (no members row) still counts

	if n, err := be.CountViewerItems(ctx, "a@t.test"); err != nil || n != 3 {
		t.Fatalf("CountViewerItems(a) = %d, %v; want 3", n, err)
	}
	if n, err := be.CountViewerItems(ctx, "b@t.test"); err != nil || n != 1 {
		t.Fatalf("CountViewerItems(b) = %d, %v; want 1", n, err)
	}
	if n, err := be.CountItemMembers(ctx, i1); err != nil || n != 2 {
		t.Fatalf("CountItemMembers(i1) = %d, %v; want 2", n, err)
	}
	if n, err := be.CountItemMembers(ctx, i2); err != nil || n != 1 {
		t.Fatalf("CountItemMembers(i2) = %d, %v; want 1 (archived included)", n, err)
	}
	if n, err := be.CountViewerItems(ctx, "none@t.test"); err != nil || n != 0 {
		t.Fatalf("CountViewerItems(none) = %d, %v; want 0", n, err)
	}
	if n, err := be.CountItemMembers(ctx, i3+1000); err != nil || n != 0 {
		t.Fatalf("CountItemMembers(missing) = %d, %v; want 0", n, err)
	}
}

func TestPGLockItemForMemberNotFound(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	id := seedItem(t, pool, "x")
	seedMember(t, pool, id, "a@t.test", 0, 0, false)

	check := func(itemID int64, email string, want error) {
		t.Helper()
		err := be.InTx(ctx, func(q db.Querier) error { return lockItemForMember(ctx, q, itemID, email) })
		if !errors.Is(err, want) {
			t.Fatalf("lockItemForMember(%d, %s) = %v, want %v", itemID, email, err, want)
		}
	}
	check(id, "a@t.test", nil)
	check(id, "b@t.test", errItemNotFound)
	check(id+1000, "a@t.test", errItemNotFound)
}

func TestPGLockSerialisation(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	id := seedItem(t, pool, "x")
	seedMember(t, pool, id, "a@t.test", 0, 0, false)

	held := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	// A failing assertion must not leave tx A holding a connection (pool.Close would wait for it).
	var releaseOnce sync.Once
	releaseA := func() { releaseOnce.Do(func() { close(release) }) }
	t.Cleanup(func() {
		releaseA()
		select {
		case <-done:
		case <-time.After(30 * time.Second):
		}
	})
	go func() {
		done <- be.InTx(ctx, func(q db.Querier) error {
			if err := lockItemForMember(ctx, q, id, "a@t.test"); err != nil {
				return err
			}
			close(held)
			<-release
			return nil
		})
	}()
	select {
	case <-held:
	case err := <-done:
		t.Fatalf("tx A ended before holding the lock: %v", err)
	case <-time.After(30 * time.Second):
		t.Fatal("tx A never took the lock")
	}

	// Tx B cannot take the lock while A holds it.
	txB, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = txB.Rollback(ctx) }()
	if _, err := txB.Exec(ctx, "SET LOCAL lock_timeout = '200ms'"); err != nil {
		t.Fatal(err)
	}
	_, err = db.New(txB).LockItem(ctx, id)
	if code, _ := pgCode(err); code != "55P03" {
		t.Fatalf("tx B LockItem err = %v (code %q), want 55P03", err, code)
	}
	_ = txB.Rollback(ctx)

	releaseA()
	if err := <-done; err != nil {
		t.Fatalf("tx A: %v", err)
	}

	// After A commits, a fresh tx B takes it.
	txC, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = txC.Rollback(ctx) }()
	if _, err := txC.Exec(ctx, "SET LOCAL lock_timeout = '5s'"); err != nil {
		t.Fatal(err)
	}
	if got, err := db.New(txC).LockItem(ctx, id); err != nil || got != id {
		t.Fatalf("fresh LockItem = %d, %v", got, err)
	}
}
