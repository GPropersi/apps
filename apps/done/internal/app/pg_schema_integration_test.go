//go:build integration

package app

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"

	"github.com/gpropersi/apps/apps/done/migrations"
)

// pgCode returns the SQLSTATE and constraint name of a Postgres error ("" and "" for nil or a non-PG error).
func pgCode(err error) (string, string) {
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		return pe.Code, pe.ConstraintName
	}
	return "", ""
}

func TestPGMigrateFromVersion1(t *testing.T) {
	be, dbName := newEmptyDB(t)
	ctx := context.Background()
	pool := newAdminPool(t, dbName)

	sqlDB := stdlib.OpenDBFromPool(pool)
	defer func() { _ = sqlDB.Close() }()
	provider, err := goose.NewProvider(goose.DialectPostgres, sqlDB, migrations.FS)
	if err != nil {
		t.Fatalf("provider: %v", err)
	}
	res, err := provider.UpTo(ctx, 1)
	if err != nil {
		t.Fatalf("UpTo(1): %v", err)
	}
	if len(res) != 1 {
		t.Fatalf("UpTo(1) applied %d, want 1", len(res))
	}

	if _, err := pool.Exec(ctx, "INSERT INTO members (email) VALUES ('keep@t.test')"); err != nil {
		t.Fatalf("insert member: %v", err)
	}
	n, err := be.Migrate(ctx)
	if err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	if want := embeddedMigrationCount(t) - 1; n != want {
		t.Fatalf("Migrate applied %d, want %d", n, want)
	}
	var rows int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM members WHERE email = 'keep@t.test'").Scan(&rows); err != nil || rows != 1 {
		t.Fatalf("members row after upgrade: rows=%d err=%v", rows, err)
	}
	n, err = be.Migrate(ctx)
	if err != nil || n != 0 {
		t.Fatalf("second Migrate applied %d err=%v, want 0", n, err)
	}
}

// publicTables returns the sorted base table names in the public schema.
func publicTables(t *testing.T, pool interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}) string {
	t.Helper()
	rows, err := pool.Query(context.Background(),
		"SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name")
	if err != nil {
		t.Fatalf("list tables: %v", err)
	}
	defer rows.Close()
	var names []string
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			t.Fatalf("scan table: %v", err)
		}
		names = append(names, n)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("tables rows: %v", err)
	}
	return strings.Join(names, ",")
}

// TestPGMigrateDownUp rolls a fully migrated database back to version 1 and up again, so a wrong drop order in a Down section fails here.
func TestPGMigrateDownUp(t *testing.T) {
	_, dbName := newEmptyDB(t)
	ctx := context.Background()
	pool := newAdminPool(t, dbName)

	sqlDB := stdlib.OpenDBFromPool(pool)
	defer func() { _ = sqlDB.Close() }()
	provider, err := goose.NewProvider(goose.DialectPostgres, sqlDB, migrations.FS)
	if err != nil {
		t.Fatalf("provider: %v", err)
	}
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("Up: %v", err)
	}
	const full = "applied_ops,goose_db_version,item_members,items,logs,members,user_settings"
	if got := publicTables(t, pool); got != full {
		t.Fatalf("tables after Up = %s, want %s", got, full)
	}
	if _, err := provider.DownTo(ctx, 1); err != nil {
		t.Fatalf("DownTo(1): %v", err)
	}
	if got, want := publicTables(t, pool), "goose_db_version,members"; got != want {
		t.Fatalf("tables after DownTo(1) = %s, want %s", got, want)
	}
	if _, err := provider.Up(ctx); err != nil {
		t.Fatalf("second Up: %v", err)
	}
	if got := publicTables(t, pool); got != full {
		t.Fatalf("tables after second Up = %s, want %s", got, full)
	}
	v, err := provider.GetDBVersion(ctx)
	if err != nil || v != 5 {
		t.Fatalf("version = %d err=%v, want 5", v, err)
	}
}

// TestPGMigrateAddsTimeZoneConfirmed upgrades a version-4 database that already holds a settings row: the row reads
// false and the column default is false.
func TestPGMigrateAddsTimeZoneConfirmed(t *testing.T) {
	be, dbName := newEmptyDB(t)
	ctx := context.Background()
	pool := newAdminPool(t, dbName)

	sqlDB := stdlib.OpenDBFromPool(pool)
	defer func() { _ = sqlDB.Close() }()
	provider, err := goose.NewProvider(goose.DialectPostgres, sqlDB, migrations.FS)
	if err != nil {
		t.Fatalf("provider: %v", err)
	}
	if _, err := provider.UpTo(ctx, 4); err != nil {
		t.Fatalf("UpTo(4): %v", err)
	}
	if _, err := pool.Exec(ctx, "INSERT INTO user_settings (email) VALUES ('old@t.test')"); err != nil {
		t.Fatalf("insert user_settings: %v", err)
	}
	if _, err := be.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	var confirmed bool
	if err := pool.QueryRow(ctx, "SELECT time_zone_confirmed FROM user_settings WHERE email = 'old@t.test'").Scan(&confirmed); err != nil || confirmed {
		t.Fatalf("existing row time_zone_confirmed = %v err=%v, want false", confirmed, err)
	}
	var def string
	err = pool.QueryRow(ctx, `SELECT column_default FROM information_schema.columns
		WHERE table_name = 'user_settings' AND column_name = 'time_zone_confirmed'`).Scan(&def)
	if err != nil || def != "false" {
		t.Fatalf("column default = %q err=%v, want false", def, err)
	}
}

func TestPGSchemaBehaviour(t *testing.T) {
	_, dbName := newTestDB(t)
	ctx := context.Background()
	pool := newAdminPool(t, dbName)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}

	exec("INSERT INTO items (id, name) VALUES (1, 'base')")
	exec("INSERT INTO logs (item_id, email, day, count) VALUES (1, 'a@t.test', '2026-01-01', 1)")
	_, err := pool.Exec(ctx, "INSERT INTO logs (item_id, email, day, count) VALUES (1, 'a@t.test', '2026-01-01', 2)")
	if code, _ := pgCode(err); code != "23505" {
		t.Fatalf("duplicate logs row: code %q err %v, want 23505", code, err)
	}

	// user_settings defaults
	exec("INSERT INTO user_settings (email) VALUES ('s@t.test')")
	var got string
	q := "SELECT time_zone || '|' || day_ends_at || '|' || week_start || '|' || tap_mode || '|' || celebration || '|' || haptics || '|' || tile_look || '|' || scheme FROM user_settings WHERE email = 's@t.test'"
	if err := pool.QueryRow(ctx, q).Scan(&got); err != nil {
		t.Fatalf("read settings: %v", err)
	}
	if want := "America/Los_Angeles|3|monday|tap|goals|true|tint|confetti"; got != want {
		t.Fatalf("settings defaults = %q, want %q", got, want)
	}

	// note-only row is accepted and is what the has_logs predicate sees
	exec("INSERT INTO items (id, name) VALUES (2, 'noteonly')")
	exec("INSERT INTO logs (item_id, email, day, count, note) VALUES (2, 'a@t.test', '2026-01-01', 0, 'hi')")
	var exists bool
	if err := pool.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM logs WHERE item_id = $1)", 2).Scan(&exists); err != nil || !exists {
		t.Fatalf("note-only row not seen by EXISTS: exists=%v err=%v", exists, err)
	}

	// cascade on item delete
	exec("INSERT INTO item_members (item_id, email) VALUES (1, 'a@t.test')")
	exec("INSERT INTO applied_ops (item_id, email, op_id, payload_hash, result) VALUES (1, 'a@t.test', 'op1', decode(repeat('00', 32), 'hex'), '{}')")
	for _, tbl := range []string{"item_members", "logs", "applied_ops"} {
		var n int
		if err := pool.QueryRow(ctx, "SELECT count(*) FROM "+tbl+" WHERE item_id = 1").Scan(&n); err != nil || n == 0 {
			t.Fatalf("%s has no seeded row before the delete (n=%d err=%v): the cascade check would be vacuous", tbl, n, err)
		}
	}
	exec("DELETE FROM items WHERE id = 1")
	for _, tbl := range []string{"item_members", "logs", "applied_ops"} {
		var n int
		if err := pool.QueryRow(ctx, "SELECT count(*) FROM "+tbl+" WHERE item_id = 1").Scan(&n); err != nil || n != 0 {
			t.Fatalf("%s rows after item delete = %d err=%v, want 0", tbl, n, err)
		}
	}
}

func TestPGConstraints(t *testing.T) {
	_, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)

	const hash = "decode(repeat('00', 32), 'hex')"
	// want == "" means the statement must be accepted; otherwise it must fail with that constraint and 23514.
	cases := []struct{ name, sql, want string }{
		{"settings email", "INSERT INTO user_settings (email) VALUES ('Up@t.test')", "user_settings_email_check"},
		{"settings tz empty", "INSERT INTO user_settings (email, time_zone) VALUES ('a@t.test', '')", "user_settings_time_zone_check"},
		{"settings tz 65", "INSERT INTO user_settings (email, time_zone) VALUES ('a@t.test', repeat('x', 65))", "user_settings_time_zone_check"},
		{"settings tz 64 ok", "INSERT INTO user_settings (email, time_zone) VALUES ('a@t.test', repeat('x', 64))", ""},
		{"settings day_ends 7", "INSERT INTO user_settings (email, day_ends_at) VALUES ('a@t.test', 7)", "user_settings_day_ends_at_check"},
		{"settings day_ends -1", "INSERT INTO user_settings (email, day_ends_at) VALUES ('a@t.test', -1)", "user_settings_day_ends_at_check"},
		{"settings day_ends 0 ok", "INSERT INTO user_settings (email, day_ends_at) VALUES ('a@t.test', 0)", ""},
		{"settings day_ends 6 ok", "INSERT INTO user_settings (email, day_ends_at) VALUES ('a@t.test', 6)", ""},
		{"settings week_start bad", "INSERT INTO user_settings (email, week_start) VALUES ('a@t.test', 'friday')", "user_settings_week_start_check"},
		{"settings week_start sunday ok", "INSERT INTO user_settings (email, week_start) VALUES ('a@t.test', 'sunday')", ""},
		{"settings tap_mode bad", "INSERT INTO user_settings (email, tap_mode) VALUES ('a@t.test', 'x')", "user_settings_tap_mode_check"},
		{"settings tap_mode hold ok", "INSERT INTO user_settings (email, tap_mode) VALUES ('a@t.test', 'hold')", ""},
		{"settings celebration bad", "INSERT INTO user_settings (email, celebration) VALUES ('a@t.test', 'x')", "user_settings_celebration_check"},
		{"settings celebration always ok", "INSERT INTO user_settings (email, celebration) VALUES ('a@t.test', 'always')", ""},
		{"settings celebration off ok", "INSERT INTO user_settings (email, celebration) VALUES ('a@t.test', 'off')", ""},
		{"settings tile_look bad", "INSERT INTO user_settings (email, tile_look) VALUES ('a@t.test', 'x')", "user_settings_tile_look_check"},
		{"settings tile_look strong ok", "INSERT INTO user_settings (email, tile_look) VALUES ('a@t.test', 'strong')", ""},
		{"settings scheme bad", "INSERT INTO user_settings (email, scheme) VALUES ('a@t.test', 'x')", "user_settings_scheme_check"},
		{"settings scheme frosting ok", "INSERT INTO user_settings (email, scheme) VALUES ('a@t.test', 'frosting')", ""},
		{"settings scheme candle ok", "INSERT INTO user_settings (email, scheme) VALUES ('a@t.test', 'candle')", ""},

		{"items name empty", "INSERT INTO items (name) VALUES ('')", "items_name_check"},
		{"items name padded", "INSERT INTO items (name) VALUES (' x')", "items_name_check"},
		{"items name 61", "INSERT INTO items (name) VALUES (repeat('x', 61))", "items_name_check"},
		{"items name 60 multibyte ok", "INSERT INTO items (name) VALUES (repeat('é', 60))", ""},
		{"items emoji empty", "INSERT INTO items (name, emoji) VALUES ('x', '')", "items_emoji_check"},
		{"items emoji 33 bytes", "INSERT INTO items (name, emoji) VALUES ('x', repeat('a', 33))", "items_emoji_check"},
		{"items emoji 32 bytes ok", "INSERT INTO items (name, emoji) VALUES ('x', repeat('a', 32))", ""},
		{"items name trailing space", "INSERT INTO items (name) VALUES ('x ')", "items_name_check"},
		{"items color 6", "INSERT INTO items (name, color) VALUES ('x', 6)", "items_color_check"},
		{"items color -1", "INSERT INTO items (name, color) VALUES ('x', -1)", "items_color_check"},
		{"items color 5 ok", "INSERT INTO items (name, color) VALUES ('x', 5)", ""},
		{"items mode bad", "INSERT INTO items (name, mode) VALUES ('x', 'many')", "items_mode_check"},
		{"items mode counts ok", "INSERT INTO items (name, mode) VALUES ('x', 'counts')", ""},
		// Postgres checks constraints in name order, so items_target_check (which also rejects an unknown kind) fires
		// before items_target_kind_check; the kind check is a backstop that cannot be the first to fire.
		{"items target_kind bad", "INSERT INTO items (name, target_kind) VALUES ('x', 'weekly')", "items_target_check"},
		{"items sharing_mode bad", "INSERT INTO items (name, sharing_mode) VALUES ('x', 'all')", "items_sharing_mode_check"},
		{"items sharing_mode together ok", "INSERT INTO items (name, sharing_mode) VALUES ('x', 'together')", ""},

		{"target none with value", "INSERT INTO items (name, target_kind, target_value) VALUES ('x', 'none', 3)", "items_target_check"},
		{"target none with goal", "INSERT INTO items (name, target_kind, daily_goal) VALUES ('x', 'none', 3)", "items_target_check"},
		{"target total on once", "INSERT INTO items (name, mode, target_kind, target_value) VALUES ('x', 'once', 'total', 5)", "items_target_check"},
		{"target total null value", "INSERT INTO items (name, mode, target_kind) VALUES ('x', 'counts', 'total')", "items_target_check"},
		{"target total 0", "INSERT INTO items (name, mode, target_kind, target_value) VALUES ('x', 'counts', 'total', 0)", "items_target_check"},
		{"target total 10001", "INSERT INTO items (name, mode, target_kind, target_value) VALUES ('x', 'counts', 'total', 10001)", "items_target_check"},
		{"target total with goal", "INSERT INTO items (name, mode, target_kind, target_value, daily_goal) VALUES ('x', 'counts', 'total', 5, 2)", "items_target_check"},
		{"target total 10000 ok", "INSERT INTO items (name, mode, target_kind, target_value) VALUES ('x', 'counts', 'total', 10000)", ""},
		{"target days null value", "INSERT INTO items (name, mode, target_kind) VALUES ('x', 'once', 'days')", "items_target_check"},
		{"target days 8", "INSERT INTO items (name, mode, target_kind, target_value) VALUES ('x', 'once', 'days', 8)", "items_target_check"},
		{"target days once with goal", "INSERT INTO items (name, mode, target_kind, target_value, daily_goal) VALUES ('x', 'once', 'days', 3, 2)", "items_target_check"},
		{"target days 0", "INSERT INTO items (name, mode, target_kind, target_value) VALUES ('x', 'once', 'days', 0)", "items_target_check"},
		{"target days counts goal 0", "INSERT INTO items (name, mode, target_kind, target_value, daily_goal) VALUES ('x', 'counts', 'days', 3, 0)", "items_target_check"},
		{"target total 1 ok", "INSERT INTO items (name, mode, target_kind, target_value) VALUES ('x', 'counts', 'total', 1)", ""},
		{"target days once ok", "INSERT INTO items (name, mode, target_kind, target_value) VALUES ('x', 'once', 'days', 7)", ""},
		{"target days counts null goal", "INSERT INTO items (name, mode, target_kind, target_value) VALUES ('x', 'counts', 'days', 3)", "items_target_check"},
		{"target days counts goal 1000", "INSERT INTO items (name, mode, target_kind, target_value, daily_goal) VALUES ('x', 'counts', 'days', 3, 1000)", "items_target_check"},
		{"target days counts ok", "INSERT INTO items (name, mode, target_kind, target_value, daily_goal) VALUES ('x', 'counts', 'days', 3, 999)", ""},

		{"item_members email", "INSERT INTO item_members (item_id, email) VALUES (1, 'Up@t.test')", "item_members_email_check"},
		{"item_members position default 0", "INSERT INTO item_members (item_id, email) VALUES (1, 'a@t.test')", ""},

		{"logs email", "INSERT INTO logs (item_id, email, day, count) VALUES (1, 'Up@t.test', '2026-01-01', 1)", "logs_email_check"},
		{"logs count 1000", "INSERT INTO logs (item_id, email, day, count) VALUES (1, 'a@t.test', '2026-01-01', 1000)", "logs_count_check"},
		{"logs count -1", "INSERT INTO logs (item_id, email, day, count, note) VALUES (1, 'a@t.test', '2026-01-01', -1, 'n')", "logs_count_check"},
		{"logs count 999 ok", "INSERT INTO logs (item_id, email, day, count) VALUES (1, 'a@t.test', '2026-01-01', 999)", ""},
		{"logs empty note", "INSERT INTO logs (item_id, email, day, count, note) VALUES (1, 'a@t.test', '2026-01-01', 1, '')", "logs_note_check"},
		{"logs note 1001 bytes", "INSERT INTO logs (item_id, email, day, count, note) VALUES (1, 'a@t.test', '2026-01-01', 1, repeat('a', 1001))", "logs_note_check"},
		{"logs note 1000 bytes ok", "INSERT INTO logs (item_id, email, day, count, note) VALUES (1, 'a@t.test', '2026-01-01', 1, repeat('a', 1000))", ""},
		{"logs one-char note ok", "INSERT INTO logs (item_id, email, day, count, note) VALUES (1, 'a@t.test', '2026-01-01', 0, 'x')", ""},
		{"logs count 0 no note", "INSERT INTO logs (item_id, email, day, count) VALUES (1, 'a@t.test', '2026-01-01', 0)", "logs_content_check"},

		{"ops email", "INSERT INTO applied_ops (item_id, email, op_id, payload_hash, result) VALUES (1, 'Up@t.test', 'o', " + hash + ", '{}')", "applied_ops_email_check"},
		{"ops op_id empty", "INSERT INTO applied_ops (item_id, email, op_id, payload_hash, result) VALUES (1, 'a@t.test', '', " + hash + ", '{}')", "applied_ops_op_id_check"},
		{"ops op_id 65", "INSERT INTO applied_ops (item_id, email, op_id, payload_hash, result) VALUES (1, 'a@t.test', repeat('x', 65), " + hash + ", '{}')", "applied_ops_op_id_check"},
		{"ops op_id 64 ok", "INSERT INTO applied_ops (item_id, email, op_id, payload_hash, result) VALUES (1, 'a@t.test', repeat('x', 64), " + hash + ", '{}')", ""},
		{"ops hash 31 bytes", "INSERT INTO applied_ops (item_id, email, op_id, payload_hash, result) VALUES (1, 'a@t.test', 'o', decode(repeat('00', 31), 'hex'), '{}')", "applied_ops_payload_hash_check"},
		{"ops hash 33 bytes", "INSERT INTO applied_ops (item_id, email, op_id, payload_hash, result) VALUES (1, 'a@t.test', 'o', decode(repeat('00', 33), 'hex'), '{}')", "applied_ops_payload_hash_check"},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			ctx := context.Background()
			tx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatalf("begin: %v", err)
			}
			defer func() { _ = tx.Rollback(ctx) }()
			if _, err := tx.Exec(ctx, "INSERT INTO items (id, name) VALUES (1, 'base')"); err != nil {
				t.Fatalf("base item: %v", err)
			}
			// Move the id sequence past the explicit base id so a case's default-id insert never collides with it,
			// whichever order (or subset) of cases runs.
			if _, err := tx.Exec(ctx, "SELECT setval(pg_get_serial_sequence('items', 'id'), 1000)"); err != nil {
				t.Fatalf("setval: %v", err)
			}
			_, err = tx.Exec(ctx, c.sql)
			if c.want == "" {
				if err != nil {
					t.Fatalf("want accepted, got %v", err)
				}
				if strings.Contains(c.name, "position default") {
					var p int64
					if err := tx.QueryRow(ctx, "SELECT position FROM item_members WHERE item_id = 1").Scan(&p); err != nil || p != 0 {
						t.Fatalf("position = %d err=%v, want 0", p, err)
					}
				}
				return
			}
			code, con := pgCode(err)
			if code != "23514" || con != c.want {
				t.Fatalf("want 23514 %s, got code=%q constraint=%q err=%v", c.want, code, con, err)
			}
		})
	}
}
