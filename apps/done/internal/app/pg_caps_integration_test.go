//go:build integration

package app

import (
	"context"
	"strings"
	"testing"
)

// TestPGCaps ties the cap constants to the migrations: each is accepted at its value and rejected one over.
func TestPGCaps(t *testing.T) {
	_, dbName := newTestDB(t)
	pool := newAdminPool(t, dbName)
	const emoji = "\U0001F600"

	// want == "" means accepted; otherwise 23514 on that constraint.
	cases := []struct {
		name, sql, want string
		args            []any
	}{
		{"note max bytes ending in 4-byte rune",
			"INSERT INTO logs (item_id, email, day, count, note) VALUES (1, 'a@t.test', '2026-01-01', 1, $1)",
			"", []any{strings.Repeat("a", maxNoteBytes-4) + emoji}},
		{"note one byte over",
			"INSERT INTO logs (item_id, email, day, count, note) VALUES (1, 'a@t.test', '2026-01-01', 1, $1)",
			"logs_note_check", []any{strings.Repeat("a", maxNoteBytes-4) + emoji + "a"}},
		{"name max code points of 4-byte runes",
			"INSERT INTO items (name) VALUES ($1)",
			"", []any{strings.Repeat(emoji, maxItemNameChars)}},
		{"name one code point over",
			"INSERT INTO items (name) VALUES ($1)",
			"items_name_check", []any{strings.Repeat(emoji, maxItemNameChars+1)}},
		{"daily count max",
			"INSERT INTO logs (item_id, email, day, count) VALUES (1, 'a@t.test', '2026-01-01', $1)",
			"", []any{maxDailyCount}},
		{"daily count one over",
			"INSERT INTO logs (item_id, email, day, count) VALUES (1, 'a@t.test', '2026-01-01', $1)",
			"logs_count_check", []any{maxDailyCount + 1}},
		{"weekly total max",
			"INSERT INTO items (name, mode, target_kind, target_value) VALUES ('x', 'counts', 'total', $1)",
			"", []any{maxWeeklyTotal}},
		{"weekly total one over",
			"INSERT INTO items (name, mode, target_kind, target_value) VALUES ('x', 'counts', 'total', $1)",
			"items_target_check", []any{maxWeeklyTotal + 1}},
		{"days target max",
			"INSERT INTO items (name, mode, target_kind, target_value) VALUES ('x', 'once', 'days', $1)",
			"", []any{maxDaysTarget}},
		{"days target one over",
			"INSERT INTO items (name, mode, target_kind, target_value) VALUES ('x', 'once', 'days', $1)",
			"items_target_check", []any{maxDaysTarget + 1}},
		{"emoji max bytes",
			"INSERT INTO items (name, emoji) VALUES ('x', $1)",
			"", []any{strings.Repeat("a", maxEmojiBytes)}},
		{"emoji one byte over",
			"INSERT INTO items (name, emoji) VALUES ('x', $1)",
			"items_emoji_check", []any{strings.Repeat("a", maxEmojiBytes+1)}},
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
			if _, err := tx.Exec(ctx, "SELECT setval(pg_get_serial_sequence('items', 'id'), 1000)"); err != nil {
				t.Fatalf("setval: %v", err)
			}
			_, err = tx.Exec(ctx, c.sql, c.args...)
			if c.want == "" {
				if err != nil {
					t.Fatalf("want accepted, got %v", err)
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
