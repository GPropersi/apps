package app

import "unicode/utf8"

// The cap numbers. web/src/caps.ts carries the same names and values; TestCapsMatchTS fails on drift.
const (
	// maxItemsPerPerson is memberships per email, archived included. A soft cap: create is count-then-insert.
	maxItemsPerPerson = 500
	// maxMembersPerItem is membership rows per item, pending included. A hard cap, checked under LockItem.
	maxMembersPerItem = 20
	// maxItemNameChars is Unicode code points; mirrors items_name_check (char_length BETWEEN 1 AND 60).
	maxItemNameChars = 60
	// maxDailyCount mirrors logs_count_check (count BETWEEN 0 AND 999).
	maxDailyCount = 999
	// maxWeeklyTotal mirrors the total-target bound of items_target_check (BETWEEN 1 AND 10000).
	maxWeeklyTotal = 10000
	// maxDaysTarget mirrors the days-target bound of items_target_check (BETWEEN 1 AND 7).
	maxDaysTarget = 7
	// maxEmojiBytes is UTF-8 bytes; mirrors items_emoji_check (octet_length(emoji) BETWEEN 1 AND 32).
	maxEmojiBytes = 32
	// maxNoteBytes is UTF-8 bytes; mirrors logs_note_check (octet_length(note) <= 1000).
	maxNoteBytes = 1000
	// maxOpEnvelopeBytes is the budget for an encoded op minus its note, measured by TestOpEnvelopeBudget.
	maxOpEnvelopeBytes = 400
	// exportLimit is CSV exports allowed per viewer per window.
	exportLimit = 5
	// exportWindowMinutes is the export window in minutes; convert with `exportWindowMinutes * time.Minute` at the use site.
	exportWindowMinutes = 10
)

// nameChars counts Unicode code points, the unit of maxItemNameChars and Postgres char_length.
func nameChars(s string) int {
	return utf8.RuneCountInString(s)
}

// validNote reports whether s is a storable note: valid UTF-8, at most maxNoteBytes bytes, and no C0 control
// character other than newline and tab and no U+007F (so a JSON-encoded note cannot outgrow the body cap).
// The empty note is valid here; Step 5 stores it as NULL.
func validNote(s string) bool {
	if len(s) > maxNoteBytes || !utf8.ValidString(s) {
		return false
	}
	for _, r := range s {
		if (r < 0x20 && r != '\n' && r != '\t') || r == 0x7f {
			return false
		}
	}
	return true
}
