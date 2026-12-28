//go:build integration

package app

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// logsDump is every logs row of an item as text (all columns), so two dumps are equal only when no byte changed.
func logsDump(t *testing.T, pool *pgxpool.Pool, itemID int64) string {
	t.Helper()
	var s string
	if err := pool.QueryRow(context.Background(), "SELECT coalesce(string_agg(l::text, '|' ORDER BY l.email, l.day), '') FROM logs l WHERE l.item_id = $1", itemID).Scan(&s); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestPGSetSharingModePersistsAndLeavesLogsUntouched(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()

	id := seedItem(t, pool, "shared")
	seedMember(t, pool, id, "owner@t.test", 0, 0, false)
	seedMember(t, pool, id, "other@t.test", 0, 0, false) // not the creator: any member may switch
	for _, email := range []string{"owner@t.test", "other@t.test"} {
		if _, err := pool.Exec(ctx, "INSERT INTO logs (item_id, email, day, count) VALUES ($1, $2, '2026-03-01', 3)", id, email); err != nil {
			t.Fatal(err)
		}
	}
	before := logsDump(t, pool, id)
	if before == "" {
		t.Fatal("no logs seeded")
	}

	var updatedBefore time.Time
	if err := pool.QueryRow(ctx, "SELECT updated_at FROM items WHERE id = $1", id).Scan(&updatedBefore); err != nil {
		t.Fatal(err)
	}
	row, found, err := setSharingMode(ctx, be, "other@t.test", id, "together")
	if err != nil || !found || row.SharingMode != "together" {
		t.Fatalf("switch to together = %+v, %v, %v", row, found, err)
	}
	var stored string
	if err := pool.QueryRow(ctx, "SELECT sharing_mode FROM items WHERE id = $1", id).Scan(&stored); err != nil || stored != "together" {
		t.Fatalf("stored sharing_mode = %q, %v", stored, err)
	}
	var updatedAfter time.Time
	if err := pool.QueryRow(ctx, "SELECT updated_at FROM items WHERE id = $1", id).Scan(&updatedAfter); err != nil || !updatedAfter.After(updatedBefore) {
		t.Fatalf("updated_at %v did not advance past %v (%v)", updatedAfter, updatedBefore, err)
	}
	got, err := be.GetViewerItem(ctx, db.GetViewerItemParams{ItemID: id, ViewerEmail: "owner@t.test"})
	if err != nil || got.SharingMode != "together" {
		t.Fatalf("GetViewerItem = %+v, %v", got, err)
	}
	if row, found, err = setSharingMode(ctx, be, "owner@t.test", id, "each"); err != nil || !found || row.SharingMode != "each" {
		t.Fatalf("switch back = %+v, %v, %v", row, found, err)
	}
	if after := logsDump(t, pool, id); after != before {
		t.Fatalf("logs changed by a switch:\nbefore %q\nafter  %q", before, after)
	}
}

func TestPGSetSharingModeNonMemberIsNotFound(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()

	id := seedItem(t, pool, "theirs")
	seedMember(t, pool, id, "owner@t.test", 0, 0, false)
	if _, found, err := setSharingMode(ctx, be, "stranger@t.test", id, "together"); err != nil || found {
		t.Fatalf("non-member = found %v, %v", found, err)
	}
	if _, found, err := setSharingMode(ctx, be, "owner@t.test", id+999, "together"); err != nil || found {
		t.Fatalf("missing item = found %v, %v", found, err)
	}
	var stored string
	if err := pool.QueryRow(ctx, "SELECT sharing_mode FROM items WHERE id = $1", id).Scan(&stored); err != nil || stored != "each" {
		t.Fatalf("stored sharing_mode = %q, %v; want each untouched", stored, err)
	}
}
