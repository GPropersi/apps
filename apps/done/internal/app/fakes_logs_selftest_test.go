package app

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

func TestFakeSetLogRefusesEmptyRow(t *testing.T) {
	s := newFakeStore()
	err := s.SetLog(context.Background(), db.SetLogParams{ItemID: 1, Email: "a@t.test", Day: testDay("2026-12-01"), Count: 0})
	if err == nil || !strings.Contains(err.Error(), "logs_content_check") {
		t.Fatalf("SetLog count 0 note NULL = %v, want logs_content_check error", err)
	}
	if len(s.logs) != 0 {
		t.Fatalf("rows = %d, want 0", len(s.logs))
	}
}

func TestFakeSetLogKeepsLoggedAtAndSums(t *testing.T) {
	s := newFakeStore()
	ctx := context.Background()
	t1 := pgtype.Timestamptz{Time: time.Date(2026, 12, 1, 1, 0, 0, 0, time.UTC), Valid: true}
	t2 := pgtype.Timestamptz{Time: t1.Time.Add(time.Hour), Valid: true}
	for _, p := range []db.SetLogParams{
		{ItemID: 1, Email: "a@t.test", Day: testDay("2026-12-01"), Count: 1, Now: t1},
		{ItemID: 1, Email: "a@t.test", Day: testDay("2026-12-01"), Count: 2, Now: t2},
		{ItemID: 1, Email: "b@t.test", Day: testDay("2026-12-01"), Count: 4, Now: t2},
	} {
		if err := s.SetLog(ctx, p); err != nil {
			t.Fatal(err)
		}
	}
	got, err := s.GetLog(ctx, db.GetLogParams{ItemID: 1, Email: "a@t.test", Day: testDay("2026-12-01")})
	if err != nil || !got.LoggedAt.Time.Equal(t1.Time) || !got.UpdatedAt.Time.Equal(t2.Time) || got.Count != 2 {
		t.Fatalf("row = %+v, %v", got, err)
	}
	all, _ := s.SumItemCount(ctx, db.SumItemCountParams{ItemID: 1})
	mine, _ := s.SumItemCount(ctx, db.SumItemCountParams{ItemID: 1, Email: pgtype.Text{String: "a@t.test", Valid: true}})
	if all != 6 || mine != 2 {
		t.Fatalf("sums = %d, %d; want 6, 2", all, mine)
	}
	rows, _ := s.ListDayCounts(ctx, db.ListDayCountsParams{ItemID: 1, FromDay: testDay("2026-12-01"), ToDay: testDay("2026-12-01")})
	if len(rows) != 1 || rows[0].Total != 6 {
		t.Fatalf("day counts = %+v", rows)
	}
}

func TestFakePruneOldestFirstWithinBatchAndUndo(t *testing.T) {
	s := newFakeStore()
	ctx := context.Background()
	cutoff := time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC)
	hash := make([]byte, 32)
	for i, off := range []time.Duration{-3 * time.Hour, -time.Hour, -2 * time.Hour, 0} {
		id := string(rune('a' + i))
		err := s.InsertAppliedOp(ctx, db.InsertAppliedOpParams{ItemID: 1, Email: "a@t.test", OpID: id, PayloadHash: hash,
			Result: []byte("{}"), CreatedAt: pgtype.Timestamptz{Time: cutoff.Add(off), Valid: true}})
		if err != nil {
			t.Fatal(err)
		}
	}
	err := s.InTx(ctx, func(q db.Querier) error {
		n, err := q.PruneAppliedOps(ctx, db.PruneAppliedOpsParams{Cutoff: pgtype.Timestamptz{Time: cutoff, Valid: true}, Batch: 2})
		if n != 2 || err != nil {
			t.Fatalf("prune = %d, %v", n, err)
		}
		if s.pruneBatchLimit != 2 {
			t.Fatalf("batch limit = %d, want 2", s.pruneBatchLimit)
		}
		if len(s.appliedOps) != 2 || s.appliedOps[0].OpID != "b" {
			t.Fatalf("left = %+v", s.appliedOps)
		}
		return context.Canceled
	})
	if err == nil || len(s.appliedOps) != 4 || s.pruneCalls != 1 {
		t.Fatalf("after rollback: err=%v ops=%d pruneCalls=%d", err, len(s.appliedOps), s.pruneCalls)
	}
}
