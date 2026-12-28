//go:build integration

package app

import (
	"context"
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
