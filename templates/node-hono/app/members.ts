// Member search helpers (go-react `members.go`, fastapi-react `api.py`): the prefix rules and the range upper bound, plus
// the trim set shared with the notes text.

export const MAX_MEMBER_SUGGESTIONS = 8;
export const MEMBER_QUERY_MIN = 2;
export const MEMBER_QUERY_MAX = 64;
export const MEMBER_SEARCH_LIMIT = 60;
export const MEMBER_SEARCH_WINDOW_S = 60;

// Go's `unicode.IsSpace` set, which `strings.TrimSpace` uses. JavaScript's `String.prototype.trim` differs (it also
// trims U+FEFF and not U+0085), so the set is spelled out.
const GO_SPACE = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
  0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

/** `strings.TrimSpace`: trims Go's space set from both ends. */
export function goTrim(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && GO_SPACE.has(s.charCodeAt(start))) start += 1;
  while (end > start && GO_SPACE.has(s.charCodeAt(end - 1))) end -= 1;
  return s.slice(start, end);
}

/** Trimmed and lower-cased q, or null when it is shorter than 2, longer than 64, or holds a character outside printable
 *  ASCII 0x21-0x7e (checked before lower-casing, so no non-ASCII character folds into ASCII). */
export function normalizeMemberPrefix(q: string): string | null {
  const p = goTrim(q);
  const length = [...p].length;
  if (length < MEMBER_QUERY_MIN || length > MEMBER_QUERY_MAX) return null;
  for (let i = 0; i < p.length; i += 1) {
    const code = p.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return null;
  }
  return p.toLowerCase();
}

/** The exclusive upper bound of the prefix range: the last character incremented (0x7e becomes 0x7f). */
export function prefixUpper(prefix: string): string {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}
