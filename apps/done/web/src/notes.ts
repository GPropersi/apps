import { maxNoteBytes } from "./caps";

const encoder = new TextEncoder();

/**
 * Same rules as Go validNote: no lone surrogates, at most maxNoteBytes UTF-8 bytes, no C0 control character other
 * than newline and tab, no U+007F. The empty note is valid (the server stores it as NULL).
 */
export function validNote(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return false;
      }
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    } else if ((c < 0x20 && c !== 0x0a && c !== 0x09) || c === 0x7f) {
      return false;
    }
  }
  return encoder.encode(s).length <= maxNoteBytes;
}
