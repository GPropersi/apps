// The cap numbers. internal/app/caps.go carries the same names and values; TestCapsMatchTS fails on drift.
// Keep one `export const <name> = <n>;` per line: that test parses them.

/** Memberships per email, archived included (a soft cap on the server). */
export const maxItemsPerPerson = 500;
/** Membership rows per item, pending included. */
export const maxMembersPerItem = 20;
/** Unicode code points; mirrors items_name_check (char_length BETWEEN 1 AND 60). */
export const maxItemNameChars = 60;
/** Mirrors logs_count_check (count BETWEEN 0 AND 999). */
export const maxDailyCount = 999;
/** Mirrors the total-target bound of items_target_check (BETWEEN 1 AND 10000). */
export const maxWeeklyTotal = 10000;
/** Mirrors the days-target bound of items_target_check (BETWEEN 1 AND 7). */
export const maxDaysTarget = 7;
/** UTF-8 bytes; mirrors items_emoji_check (octet_length(emoji) BETWEEN 1 AND 32). */
export const maxEmojiBytes = 32;
/** UTF-8 bytes; mirrors logs_note_check (octet_length(note) <= 1000). */
export const maxNoteBytes = 1000;
/** Budget for the encoded op minus its note (measured by TestOpEnvelopeBudget). */
export const maxOpEnvelopeBytes = 400;
/** CSV exports allowed per viewer per window. */
export const exportLimit = 5;
/** The export window in minutes. */
export const exportWindowMinutes = 10;

/** Code points, not UTF-16 units: the unit of maxItemNameChars. */
export function nameChars(s: string): number {
  return [...s].length;
}
