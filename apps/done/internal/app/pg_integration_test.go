//go:build integration

package app

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io/fs"
	"net"
	"net/url"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/gpropersi/apps/apps/done/internal/platform"
	"github.com/gpropersi/apps/apps/done/migrations"
)

// pgEnv reads the throwaway Postgres coordinates test_pg.sh exports. A missing variable is a failure, never a skip:
// a skipped integration test would pass vacuously.
type pgEnv struct {
	host, user, password string
	port                 int
}

func loadPGEnv(t *testing.T) pgEnv {
	t.Helper()
	get := func(k string) string {
		v := os.Getenv(k)
		if v == "" {
			t.Fatalf("%s is not set: run these tests through apps/done/test_pg.sh", k)
		}
		return v
	}
	port, err := strconv.Atoi(get("DONE_PG_PORT"))
	if err != nil {
		t.Fatalf("DONE_PG_PORT is not a number: %v", err)
	}
	return pgEnv{host: get("DONE_PG_HOST"), port: port, user: get("DONE_PG_USER"), password: get("DONE_PG_PASSWORD")}
}

func (e pgEnv) dsn(dbName string) string {
	u := url.URL{
		Scheme:   "postgres",
		User:     url.UserPassword(e.user, e.password),
		Host:     net.JoinHostPort(e.host, strconv.Itoa(e.port)),
		Path:     "/" + dbName,
		RawQuery: "sslmode=disable",
	}
	return u.String()
}

// newEmptyDB creates a uniquely named database and connects the app backend to it without migrating, so migration
// tests can start from nothing. The database is dropped when the test ends.
func newEmptyDB(t *testing.T) (Backend, string) {
	t.Helper()
	env := loadPGEnv(t)
	ctx := context.Background()

	admin, err := pgxpool.New(ctx, env.dsn("postgres"))
	if err != nil {
		t.Fatalf("admin pool: %v", err)
	}
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		admin.Close()
		t.Fatalf("random name: %v", err)
	}
	name := "done_t_" + hex.EncodeToString(b[:])
	if _, err := admin.Exec(ctx, fmt.Sprintf("CREATE DATABASE %s", name)); err != nil {
		admin.Close()
		t.Fatalf("create database %s: %v", name, err)
	}

	cfg := platform.Config{DBHost: env.host, DBPort: env.port, DBName: name, DBUser: env.user, DBPassword: env.password}
	be, err := ConnectPostgres(ctx, cfg)
	if err != nil {
		_, _ = admin.Exec(ctx, fmt.Sprintf("DROP DATABASE IF EXISTS %s WITH (FORCE)", name))
		admin.Close()
		t.Fatalf("connect %s: %v", name, err)
	}
	t.Cleanup(func() {
		be.Close()
		dctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if _, err := admin.Exec(dctx, fmt.Sprintf("DROP DATABASE IF EXISTS %s WITH (FORCE)", name)); err != nil {
			t.Errorf("drop database %s: %v", name, err)
		}
		admin.Close()
	})
	return be, name
}

// newTestDB is newEmptyDB followed by Migrate.
func newTestDB(t *testing.T) (Backend, string) {
	t.Helper()
	be, name := newEmptyDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if _, err := be.Migrate(ctx); err != nil {
		t.Fatalf("migrate %s: %v", name, err)
	}
	return be, name
}

// newAdminPool opens an extra pool to the named database (the app pool is capped at 2 connections), closed at test end.
func newAdminPool(t *testing.T, dbName string) *pgxpool.Pool {
	t.Helper()
	env := loadPGEnv(t)
	pool, err := pgxpool.New(context.Background(), env.dsn(dbName))
	if err != nil {
		t.Fatalf("pool to %s: %v", dbName, err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// waitForLockWaiter polls pg_stat_activity until some backend other than excludePID waits on a lock in this database,
// bounded at 10 s. Steps 1, 4 and 5 use it to know a goroutine's statement is blocked before releasing the holder.
func waitForLockWaiter(t *testing.T, pool *pgxpool.Pool, excludePID int32) {
	t.Helper()
	ctx := context.Background()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		var n int
		err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> $1`, excludePID).Scan(&n)
		if err != nil {
			t.Fatalf("waitForLockWaiter: poll pg_stat_activity: %v", err)
		}
		if n > 0 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("waitForLockWaiter: no backend waited on a lock within 10s (the statement under test never blocked)")
}

// waitForLockWaiters is waitForLockWaiter for n backends: it polls until at least n backends other than excludePID wait
// on a lock in this database, bounded at 10 s. A timeout means a goroutine is waiting on the 2-connection app pool
// rather than on a lock.
func waitForLockWaiters(t *testing.T, pool *pgxpool.Pool, excludePID int32, n int) {
	t.Helper()
	ctx := context.Background()
	deadline := time.Now().Add(10 * time.Second)
	var got int
	for time.Now().Before(deadline) {
		err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> $1`, excludePID).Scan(&got)
		if err != nil {
			t.Fatalf("waitForLockWaiters: poll pg_stat_activity: %v", err)
		}
		if got >= n {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("waitForLockWaiters: %d backends waited on a lock within 10s, want %d (a goroutine is waiting on the pool, not a lock)", got, n)
}

// embeddedMigrationCount is the number of embedded .sql migrations, so no test hard-codes a count.
func embeddedMigrationCount(t *testing.T) int {
	t.Helper()
	files, err := fs.Glob(migrations.FS, "*.sql")
	if err != nil {
		t.Fatalf("glob migrations: %v", err)
	}
	return len(files)
}

func TestPGMigrateMembers(t *testing.T) {
	be, dbName := newEmptyDB(t)
	ctx := context.Background()
	want := embeddedMigrationCount(t)

	n, err := be.Migrate(ctx)
	if err != nil {
		t.Fatalf("first Migrate: %v", err)
	}
	if n != want {
		t.Fatalf("first Migrate applied %d, want %d (embedded .sql files)", n, want)
	}
	n, err = be.Migrate(ctx)
	if err != nil {
		t.Fatalf("second Migrate: %v", err)
	}
	if n != 0 {
		t.Fatalf("second Migrate applied %d, want 0", n)
	}

	for i := 0; i < 2; i++ {
		if err := be.RecordMember(ctx, "rec@t.test"); err != nil {
			t.Fatalf("RecordMember #%d: %v", i+1, err)
		}
	}
	var rows int
	pool := newAdminPool(t, dbName)
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM members WHERE email = $1", "rec@t.test").Scan(&rows); err != nil {
		t.Fatalf("count members: %v", err)
	}
	if rows != 1 {
		t.Fatalf("members rows for one email = %d, want 1", rows)
	}
}
