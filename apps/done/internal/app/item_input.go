package app

import (
	"math"
	"slices"
	"strings"
	"unicode"

	"github.com/jackc/pgx/v5/pgtype"
)

// itemFields are the keys an item body (POST and PUT) may carry. sharing_mode is deliberately not accepted: it
// has its own route (PUT /api/items/{id}/sharing), so an item save and a sharing switch cannot overwrite each other.
var itemFields = []string{"name", "emoji", "color", "mode", "target_kind", "target_value", "daily_goal"}

var (
	itemModes       = []string{"once", "counts"}
	itemTargetKinds = []string{"none", "total", "days"}
)

// itemInput is a validated, normalised item body: name and emoji trimmed, the nullable targets as pgtype values.
type itemInput struct {
	Name        string
	Emoji       string
	Color       int16
	Mode        string
	TargetKind  string
	TargetValue pgtype.Int4
	DailyGoal   pgtype.Int4
}

// visibleText reports whether s has no control character and at least one rune outside Unicode categories Z, Cc and
// Cf. That is the exact rule, not an "always visible" guarantee (marks, Hangul fillers and similar still pass).
func visibleText(s string) bool {
	visible := false
	for _, r := range s {
		if unicode.IsControl(r) {
			return false
		}
		if !unicode.In(r, unicode.Z, unicode.Cc, unicode.Cf) {
			visible = true
		}
	}
	return visible
}

// parseItemInput validates an item body in the contract's published order and returns the normalised input, or the
// JSON key of the first failure (ok false). Exactly one failure is reported. Every range check on target_value and
// daily_goal lives in the tuple step, after the per-key checks.
func parseItemInput(o object) (in itemInput, field string, ok bool) {
	var name string
	if o.value("name", false, &name) != valueSet {
		return in, "name", false
	}
	name = strings.TrimSpace(name)
	if n := nameChars(name); n < 1 || n > maxItemNameChars || !visibleText(name) {
		return in, "name", false
	}
	var emoji string
	if o.value("emoji", false, &emoji) != valueSet {
		return in, "emoji", false
	}
	emoji = strings.TrimSpace(emoji)
	if len(emoji) < 1 || len(emoji) > maxEmojiBytes || !visibleText(emoji) {
		return in, "emoji", false
	}
	var color int
	if o.value("color", false, &color) != valueSet || color < 0 || color > 5 {
		return in, "color", false
	}
	var mode string
	if o.value("mode", false, &mode) != valueSet || !slices.Contains(itemModes, mode) {
		return in, "mode", false
	}
	var kind string
	if o.value("target_kind", false, &kind) != valueSet || !slices.Contains(itemTargetKinds, kind) {
		return in, "target_kind", false
	}
	target, ok := optionalInt(o, "target_value")
	if !ok {
		return in, "target_value", false
	}
	goal, ok := optionalInt(o, "daily_goal")
	if !ok {
		return in, "daily_goal", false
	}
	if f, ok := checkTuple(mode, kind, target, goal); !ok {
		return in, f, false
	}
	return itemInput{
		Name: name, Emoji: emoji, Color: int16(color), Mode: mode, TargetKind: kind, TargetValue: target, DailyGoal: goal,
	}, "", true
}

// optionalInt reads a key that may be absent or null (both mean null) or an integer; anything else is not ok.
func optionalInt(o object, key string) (pgtype.Int4, bool) {
	var n int
	switch o.value(key, true, &n) {
	case valueBad:
		return pgtype.Int4{}, false
	case valueSet:
		// An integer beyond int32 is clamped, never rejected here: it is out of every allowed range, so the tuple step
		// (which owns all range checks on these keys) rejects it, and the published check order holds.
		n = max(math.MinInt32, min(math.MaxInt32, n))
		return pgtype.Int4{Int32: int32(n), Valid: true}, true
	}
	return pgtype.Int4{}, true
}

// checkTuple mirrors items_target_check exactly and names the key at fault: target_kind when the kind does not fit
// the mode, otherwise target_value or daily_goal. An unknown kind or mode is rejected (fail closed).
func checkTuple(mode, kind string, target, goal pgtype.Int4) (field string, ok bool) {
	inRange := func(v pgtype.Int4, hi int32) bool { return v.Valid && v.Int32 >= 1 && v.Int32 <= hi }
	switch kind {
	case "none":
		if target.Valid {
			return "target_value", false
		}
		if goal.Valid {
			return "daily_goal", false
		}
		return "", true
	case "total":
		if mode != "counts" {
			return "target_kind", false
		}
		if !inRange(target, maxWeeklyTotal) {
			return "target_value", false
		}
		if goal.Valid {
			return "daily_goal", false
		}
		return "", true
	case "days":
		if !inRange(target, maxDaysTarget) {
			return "target_value", false
		}
		switch mode {
		case "once":
			if goal.Valid {
				return "daily_goal", false
			}
			return "", true
		case "counts":
			if !inRange(goal, maxDailyCount) {
				return "daily_goal", false
			}
			return "", true
		}
	}
	return "target_kind", false
}
