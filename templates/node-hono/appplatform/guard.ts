// Cross-site and body-size guard for state-changing requests (port of guard.py, JSON mode only).
//
// `stateChangeRefusal` is pure: it looks only at the method, headers and Host, and returns the refusal to send or null.
// The body cap is enforced by the caller while it streams the body (`readCapped` with `BODY_CAP`); this module checks
// the declared Content-Length only. Fail closed: anything not provably same-site is refused.
//
// Order: 403 `cross_site`, 415 `unsupported_media_type`, 413 `too_large`, 400 `bad_request` (unparseable length).

export const BODY_CAP = 4096;

export interface Refusal {
  readonly status: number;
  readonly code: string;
}

/** A Headers object, a plain record, or (name, value) pairs; repeated names are allowed in the pair form. */
export type HeaderInput = Iterable<readonly [string, string]> | Record<string, string>;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const PARAM = `(${TOKEN})\\s*=\\s*(?:${TOKEN}|"(?:[^"\\\\]|\\\\.)*")`;
const MEDIA_RE = new RegExp(`^(${TOKEN}/${TOKEN})\\s*((?:;\\s*${PARAM}\\s*)*);?\\s*$`);
const PARAM_NAME_RE = new RegExp(`;\\s*${PARAM}`, "g");
const DIGITS_RE = /^[0-9]+$/;

const JSON_TYPE = "application/json";

function pairs(headers: HeaderInput): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const items: Iterable<readonly [string, string]> =
    Symbol.iterator in headers ? (headers as Iterable<readonly [string, string]>) : Object.entries(headers);
  for (const [name, value] of items) out.push([name.toLowerCase(), value]);
  return out;
}

/** The lower-cased media type, or null for an absent or malformed value (Go: `mime.ParseMediaType` error). */
function mediaType(value: string): string | null {
  const m = MEDIA_RE.exec(value.trim());
  if (m === null) return null;
  const names = [...(m[2] ?? "").matchAll(PARAM_NAME_RE)].map((p) => (p[1] ?? "").toLowerCase());
  if (new Set(names).size !== names.length) return null; // Go rejects a repeated parameter name
  return (m[1] ?? "").toLowerCase();
}

function crossSite(fetchSite: string, origins: string[], host: string): boolean {
  if (fetchSite === "cross-site") return true;
  const own = "https://" + host;
  return origins.some((o) => o !== own);
}

/** The refusal for a state-changing request, or null when it may proceed to the body read. GET, HEAD and OPTIONS pass;
 *  every other method, an unknown one included, runs the guard. */
export function stateChangeRefusal(method: string, headers: HeaderInput, host: string): Refusal | null {
  if (SAFE_METHODS.has(method.toUpperCase())) return null;

  const all = pairs(headers);
  const values = (name: string): string[] => all.filter(([k]) => k === name).map(([, v]) => v);
  const origins = values("origin");
  const fetchSite = values("sec-fetch-site")[0] ?? ""; // an empty value is absent, as in Go's Header.Get
  const contentTypes = values("content-type");
  const contentLengths = values("content-length");

  if (crossSite(fetchSite, origins, host)) return { status: 403, code: "cross_site" };

  const ct = contentTypes[0];
  if (ct === undefined || mediaType(ct) !== JSON_TYPE) return { status: 415, code: "unsupported_media_type" };

  const cl = contentLengths[0];
  if (cl !== undefined) {
    const raw = cl.trim();
    if (!DIGITS_RE.test(raw)) return { status: 400, code: "bad_request" }; // net/http answers it with 400
    const digits = raw.replace(/^0+/, "") || "0";
    const capText = String(BODY_CAP);
    // Compare by length first so a huge digit string never goes through Number().
    if (digits.length > capText.length || Number(digits) > BODY_CAP) return { status: 413, code: "too_large" };
  }
  return null;
}
