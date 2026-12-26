//go:build integration

package app

import (
	"context"
	"errors"
	"testing"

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
