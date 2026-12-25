// Browser mirror of internal/app/days.go: the logical-day rule, driven by the shared vectors in testdata/date-vectors.json.
// All days are ISO "YYYY-MM-DD" strings. Inputs outside the contract throw rather than returning a day.

export type WeekStartDay = "monday" | "sunday";

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// parseDay returns [year, month, day] for a strict, real civil date, else throws.
function parseDay(s: string): [number, number, number] {
  const m = DAY_RE.exec(s);
  if (m === null) {
    throw new Error(`invalid day ${JSON.stringify(s)}`);
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const t = new Date(Date.UTC(y, mo - 1, d));
  // Date.UTC maps years 0-99 to 1900+, so fix the year explicitly before comparing.
  t.setUTCFullYear(y);
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) {
    throw new Error(`invalid day ${JSON.stringify(s)}`);
  }
  return [y, mo, d];
}

function toDay(t: Date): string {
  const y = String(t.getUTCFullYear()).padStart(4, "0");
  const m = String(t.getUTCMonth() + 1).padStart(2, "0");
  const d = String(t.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function utcDate(day: string): Date {
  const [y, m, d] = parseDay(day);
  const t = new Date(Date.UTC(2000, m - 1, d));
  t.setUTCFullYear(y);
  return t;
}

// addDays returns the ISO day n days after `day` (n may be negative); throws on a non-integer n or a year outside 0000-9999.
export function addDays(day: string, n: number): string {
  if (!Number.isInteger(n)) {
    throw new Error(`invalid day offset ${n}`);
  }
  const t = utcDate(day);
  t.setUTCDate(t.getUTCDate() + n);
  const year = t.getUTCFullYear();
  if (Number.isNaN(year) || year < 0 || year > 9999) {
    throw new Error(`day offset ${n} leaves the supported range`);
  }
  return toDay(t);
}

// weekStart returns the ISO day of the Monday or Sunday on or before `day`.
export function weekStart(day: string, start: WeekStartDay): string {
  if (start !== "monday" && start !== "sunday") {
    throw new Error(`invalid week start ${JSON.stringify(start)}`);
  }
  const wd = utcDate(day).getUTCDay(); // Sunday 0
  return addDays(day, start === "monday" ? -((wd + 6) % 7) : -wd);
}

// logicalDay: the instant's local wall clock in `zone`; an hour below dayEndsAt counts toward the previous local date.
// Wall-clock hours are compared (never subtracted from the instant), so DST changes cannot skew it.
export function logicalDay(instant: Date, zone: string, dayEndsAt: number): string {
  if (!Number.isInteger(dayEndsAt) || dayEndsAt < 0 || dayEndsAt > 6) {
    throw new Error(`invalid dayEndsAt ${dayEndsAt}`);
  }
  if (Number.isNaN(instant.getTime())) {
    throw new Error("invalid instant");
  }
  // Go's loadZone also rejects over 64 bytes; Intl additionally accepts offset zones such as "+05:00", which are not IANA names.
  if (zone === "" || zone === "Local" || zone.length > 64 || /^[+-]/.test(zone)) {
    throw new Error(`invalid time zone ${JSON.stringify(zone)}`);
  }
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  // Intl matches zone names case-insensitively but Go does not; reject a case variant. A different canonical name
  // (an alias such as Etc/UTC resolving to UTC) is still accepted.
  const resolved = formatter.resolvedOptions().timeZone;
  if (resolved !== zone && resolved.toLowerCase() === zone.toLowerCase()) {
    throw new Error(`invalid time zone ${JSON.stringify(zone)}`);
  }
  const parts = formatter.formatToParts(instant);
  const get = (type: string): number => {
    const p = parts.find((x) => x.type === type);
    if (p === undefined) {
      throw new Error(`missing ${type} for zone ${zone}`);
    }
    return Number(p.value);
  };
  const local = `${String(get("year")).padStart(4, "0")}-${String(get("month")).padStart(2, "0")}-${String(get("day")).padStart(2, "0")}`;
  return get("hour") < dayEndsAt ? addDays(local, -1) : local;
}
