//go:build integration

package app

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// pgSetLog upserts one log row through the app pool; an empty note is stored as NULL.
func pgSetLog(t *testing.T, be Backend, id int64, email, day string, count int32, note string, now pgtype.Timestamptz) {
	t.Helper()
	p := db.SetLogParams{ItemID: id, Email: email, Day: testDay(day), Count: count, Now: now}
	if note != "" {
		p.Note = pgtype.Text{String: note, Valid: true}
	}
	if err := be.SetLog(context.Background(), p); err != nil {
		t.Fatal(err)
	}
}

func seedAppliedOp(t *testing.T, pool *pgxpool.Pool, itemID int64, opID string, createdAt time.Time) {
	t.Helper()
	q := `INSERT INTO applied_ops (item_id, email, op_id, payload_hash, result, created_at)
	      VALUES ($1, 'a@t.test', $2, decode(repeat('00', 32), 'hex'), '{}'::jsonb, $3)`
	if _, err := pool.Exec(context.Background(), q, itemID, opID, createdAt); err != nil {
		t.Fatalf("seed op %s: %v", opID, err)
	}
}

func countOps(t *testing.T, pool *pgxpool.Pool, itemID int64) map[string]bool {
	t.Helper()
	rows, err := pool.Query(context.Background(), "SELECT op_id FROM applied_ops WHERE item_id = $1", itemID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	got := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		got[id] = true
	}
	return got
}

func TestPGSetLogKeepsLoggedAt(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	item := seedItem(t, pool, "x")
	day := testDay("2026-12-01")
	t1 := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	t2 := t1.Add(time.Hour)

	if err := be.SetLog(ctx, db.SetLogParams{ItemID: item, Email: "a@t.test", Day: day, Count: 1, Now: pgTime(t1)}); err != nil {
		t.Fatal(err)
	}
	if err := be.SetLog(ctx, db.SetLogParams{ItemID: item, Email: "a@t.test", Day: day, Count: 4,
		Note: pgtype.Text{String: "n", Valid: true}, Now: pgTime(t2)}); err != nil {
		t.Fatal(err)
	}
	got, err := be.GetLog(ctx, db.GetLogParams{ItemID: item, Email: "a@t.test", Day: day})
	if err != nil {
		t.Fatal(err)
	}
	if got.Count != 4 || got.Note.String != "n" {
		t.Fatalf("row = %+v, want count 4 note n", got)
	}
	if !got.LoggedAt.Time.Equal(t1) {
		t.Fatalf("logged_at = %v, want unchanged %v", got.LoggedAt.Time, t1)
	}
	if !got.UpdatedAt.Time.Equal(t2) {
		t.Fatalf("updated_at = %v, want %v", got.UpdatedAt.Time, t2)
	}
	if err := be.DeleteLog(ctx, db.DeleteLogParams{ItemID: item, Email: "a@t.test", Day: day}); err != nil {
		t.Fatal(err)
	}
	if _, err := be.GetLog(ctx, db.GetLogParams{ItemID: item, Email: "a@t.test", Day: day}); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("GetLog after DeleteLog = %v, want pgx.ErrNoRows", err)
	}
}

func TestPGSumAndListDayCounts(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	item := seedItem(t, pool, "x")
	other := seedItem(t, pool, "y")
	now := pgTime(time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC))
	pgSetLog(t, be, item, "a@t.test", "2026-12-01", 2, "", now)
	pgSetLog(t, be, item, "b@t.test", "2026-12-01", 3, "", now)
	pgSetLog(t, be, item, "a@t.test", "2026-12-02", 0, "note only", now)
	pgSetLog(t, be, item, "a@t.test", "2026-12-03", 5, "", now)
	pgSetLog(t, be, item, "b@t.test", "2026-12-04", 7, "", now)
	pgSetLog(t, be, other, "a@t.test", "2026-12-01", 100, "", now)

	all, err := be.SumItemCount(ctx, db.SumItemCountParams{ItemID: item})
	if err != nil || all != 17 {
		t.Fatalf("sum all = %d, %v; want 17", all, err)
	}
	mine, err := be.SumItemCount(ctx, db.SumItemCountParams{ItemID: item, Email: pgtype.Text{String: "a@t.test", Valid: true}})
	if err != nil || mine != 7 {
		t.Fatalf("sum a = %d, %v; want 7", mine, err)
	}
	none, err := be.SumItemCount(ctx, db.SumItemCountParams{ItemID: item + 999})
	if err != nil || none != 0 {
		t.Fatalf("sum empty = %d, %v; want 0", none, err)
	}

	rows, err := be.ListDayCounts(ctx, db.ListDayCountsParams{ItemID: item, FromDay: testDay("2026-12-01"), ToDay: testDay("2026-12-03")})
	if err != nil {
		t.Fatal(err)
	}
	want := []int64{5, 0, 5}
	if len(rows) != len(want) {
		t.Fatalf("rows = %d, want %d (%+v)", len(rows), len(want), rows)
	}
	for i, w := range want {
		if rows[i].Total != w {
			t.Fatalf("day %d total = %d, want %d", i, rows[i].Total, w)
		}
	}
	if rows[0].Day.Time.Format("2006-01-02") != "2026-12-01" || rows[2].Day.Time.Format("2006-01-02") != "2026-12-03" {
		t.Fatalf("range ends not inclusive: %+v", rows)
	}
	own, err := be.ListDayCounts(ctx, db.ListDayCountsParams{ItemID: item, Email: pgtype.Text{String: "b@t.test", Valid: true},
		FromDay: testDay("2026-12-01"), ToDay: testDay("2026-12-04")})
	if err != nil || len(own) != 2 || own[0].Total != 3 || own[1].Total != 7 {
		t.Fatalf("own rows = %+v, %v", own, err)
	}
}

func TestPGPruneAppliedOps(t *testing.T) {
	be, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	ctx := context.Background()
	item := seedItem(t, pool, "x")
	cutoff := time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC)
	us := time.Microsecond
	seedAppliedOp(t, pool, item, "old3", cutoff.Add(-3*time.Hour))
	seedAppliedOp(t, pool, item, "old1", cutoff.Add(-1*time.Hour))
	seedAppliedOp(t, pool, item, "old2", cutoff.Add(-2*time.Hour))
	seedAppliedOp(t, pool, item, "just-before", cutoff.Add(-us))
	seedAppliedOp(t, pool, item, "at", cutoff)
	seedAppliedOp(t, pool, item, "just-after", cutoff.Add(us))

	// Batch of 2 deletes the two oldest first.
	n, err := be.PruneAppliedOps(ctx, db.PruneAppliedOpsParams{Cutoff: pgTime(cutoff), Batch: 2})
	if err != nil || n != 2 {
		t.Fatalf("prune batch 2 = %d, %v", n, err)
	}
	left := countOps(t, pool, item)
	if left["old3"] || left["old2"] || !left["old1"] || !left["just-before"] {
		t.Fatalf("after batch 2: %v", left)
	}

	// Lock "old1" in another transaction: prune skips it without waiting.
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, "SELECT 1 FROM applied_ops WHERE op_id = 'old1' FOR UPDATE"); err != nil {
		t.Fatal(err)
	}
	pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	n, err = be.PruneAppliedOps(pctx, db.PruneAppliedOpsParams{Cutoff: pgTime(cutoff), Batch: 100})
	if err != nil || n != 1 {
		t.Fatalf("prune with a locked row = %d, %v; want 1 (just-before only)", n, err)
	}
	left = countOps(t, pool, item)
	if !left["old1"] || left["just-before"] || !left["at"] || !left["just-after"] {
		t.Fatalf("after locked prune: %v", left)
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}

	// Released: the rest older than the cutoff goes; the cutoff row and later survive.
	n, err = be.PruneAppliedOps(ctx, db.PruneAppliedOpsParams{Cutoff: pgTime(cutoff), Batch: 100})
	if err != nil || n != 1 {
		t.Fatalf("final prune = %d, %v; want 1", n, err)
	}
	left = countOps(t, pool, item)
	if len(left) != 2 || !left["at"] || !left["just-after"] {
		t.Fatalf("final: %v", left)
	}
}
