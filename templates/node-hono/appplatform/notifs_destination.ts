// Label and URL rules for a personal notification destination (the Node twin of the other templates' destination validator).
//
// delivery-api's public-address check is the real SSRF control; the host rules here only refuse the obvious.
import { isIP } from "node:net";

export const MAX_LABEL_CHARS = 50;
export const MAX_URL_LEN = 2048;
export const HINT_LEN = 3;

/** The label is empty, too long or has a control character. */
export class InvalidLabel extends Error {
  constructor(message = "platform: invalid destination label") {
    super(message);
    this.name = new.target.name;
  }
}

/** Every other destination rule (kind, scheme, host, path, length). */
export class InvalidURL extends Error {
  constructor(message = "platform: invalid destination url") {
    super(message);
    this.name = new.target.name;
  }
}

// Go's unicode.IsSpace set, which TrimSpace uses. `\x1c`-`\x1f` are not in it (they are control characters, refused below).
const GO_SPACE = "[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]+";
const GO_SPACE_RUN = new RegExp(`^${GO_SPACE}|${GO_SPACE}$`, "gu");
const BAD_ESCAPE =/%(?![0-9A-Fa-f]{2})/;
const AUTHORITY = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/;

function ipv4Octets(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^[0-9]{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function refusedV4(o: number[]): boolean {
  const [a, b] = o as [number, number, number, number];
  if (a === 0 || a === 127) return true; // this-network (includes the unspecified address) and loopback
  if (a >= 224 && a <= 239) return true; // multicast
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return a === 169 && b === 254; // link-local
}

/** Expand a canonical IPv6 text (as `new URL` serializes it, with no dotted tail) to 8 groups. */
function ipv6Groups(host: string): number[] | null {
  const halves = host.split("::");
  if (halves.length > 2) return null;
  const parse = (s: string): number[] | null => {
    if (s === "") return [];
    const groups: number[] = [];
    for (const g of s.split(":")) {
      if (!/^[0-9A-Fa-f]{1,4}$/.test(g)) return null;
      groups.push(parseInt(g, 16));
    }
    return groups;
  };
  const head = parse(halves[0] as string);
  if (head === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = parse(halves[1] as string);
  if (tail === null || head.length + tail.length > 7) return null;
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

function refusedV6(g: number[]): boolean {
  const first = g[0] as number;
  if (g.every((x) => x === 0)) return true; // unspecified
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // loopback
  if ((first & 0xff00) === 0xff00) return true; // multicast
  if ((first & 0xfe00) === 0xfc00) return true; // unique local
  if ((first & 0xffc0) === 0xfe80) return true; // link-local
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    // an IPv4-mapped address is judged as the IPv4 address it carries
    const hi = g[6] as number;
    const lo = g[7] as number;
    return refusedV4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
  }
  return false;
}

function refusedAddress(host: string): boolean {
  if (isIP(host) === 4) {
    const o = ipv4Octets(host);
    return o === null || refusedV4(o);
  }
  const g = ipv6Groups(host);
  return g === null || refusedV6(g);
}

/** Python's `urllib.parse.unquote`: decode `%XX` runs as UTF-8, with U+FFFD for invalid bytes. */
function unquote(s: string): string {
  return s.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    const bytes = run
      .split("%")
      .slice(1)
      .map((h) => parseInt(h, 16));
    return Buffer.from(bytes).toString("utf8");
  });
}

/** The path part of a URL as `urlsplit` sees it: no fragment, no query, no scheme and authority. */
function splitPath(raw: string): string {
  let rest = raw;
  const hash = rest.indexOf("#");
  if (hash >= 0) rest = rest.slice(0, hash);
  const q = rest.indexOf("?");
  if (q >= 0) rest = rest.slice(0, q);
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(rest);
  if (scheme !== null) rest = rest.slice(scheme[0].length);
  if (rest.startsWith("//")) {
    const slash = rest.indexOf("/", 2);
    rest = slash < 0 ? "" : rest.slice(slash);
  }
  return rest;
}

/**
 * Check the label and URL of a personal destination and return the trimmed label. The discord kind accepts only
 * Discord's own webhook host and path; every kind needs https. Throws InvalidLabel or InvalidURL (distinct).
 */
export function validDestination(kind: string, label: string, rawUrl: string): string {
  const clean = label.replace(GO_SPACE_RUN, "");
  const chars = [...clean];
  if (chars.length < 1 || chars.length > MAX_LABEL_CHARS || /\p{Cc}/u.test(clean)) throw new InvalidLabel();
  if (Buffer.byteLength(rawUrl, "utf8") > MAX_URL_LEN) throw new InvalidURL();
  // Go's url.Parse refuses every control character and a bad escape; the WHATWG parser would strip or pass them. A
  // backslash is refused because the WHATWG parser reads it as a slash.
  if (/[\u0000- \u007f\\]/.test(rawUrl) || BAD_ESCAPE.test(rawUrl)) throw new InvalidURL();
  // The authority is read from the text itself: the WHATWG parser would skip extra slashes and accept `https:///x`.
  const m = AUTHORITY.exec(rawUrl);
  if (m === null || (m[1] as string).toLowerCase() !== "https" || (m[2] as string) === "" || (m[2] as string).includes("@")) {
    throw new InvalidURL();
  }
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new InvalidURL();
  }
  if (u.protocol !== "https:") throw new InvalidURL();
  let host = u.hostname;
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host === "") throw new InvalidURL();
  host = host.replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new InvalidURL();
  }
  if (isIP(host) !== 0 && refusedAddress(host)) throw new InvalidURL();
  const path = unquote(splitPath(rawUrl));
  if (path.split("/").includes("..")) throw new InvalidURL();
  // `u.port` is empty for no port and for the default 443.
  if (kind === "discord" && (!["discord.com", "discordapp.com"].includes(host) || !path.startsWith("/api/webhooks/") || u.port !== "")) {
    throw new InvalidURL();
  }
  return clean;
}

function lastN(s: string, n: number): string {
  const chars = [...s];
  return chars.length > n ? chars.slice(-n).join("") : s;
}

/**
 * The 3-char display hint: the end of the URL path's last segment (query and fragment never count), or of the whole
 * URL when the path has no segment.
 */
export function destinationHint(rawUrl: string): string {
  const path = unquote(splitPath(rawUrl)).replace(/\/+$/, "");
  const seg = path.slice(path.lastIndexOf("/") + 1);
  if (seg !== "") return lastN(seg, HINT_LEN);
  return lastN(rawUrl, HINT_LEN);
}
