// Date helpers for the trips list. Dates are ISO "YYYY-MM-DD" strings with no zone: they are compared and counted as
// calendar days, and "today" is the browser's local date (on purpose, not the trip's zone).

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

type Ymd = { y: number; m: number; d: number };

export function parse(iso: string): Ymd | null {
  const m = ISO_RE.exec(iso);
  if (m === null) {
    return null;
  }
  const out = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
  return out.m >= 1 && out.m <= 12 && out.d >= 1 && out.d <= 31 ? out : null;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

// The browser's local calendar date as ISO.
export function localISO(now: Date): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function dayNumber(iso: string): number {
  const p = parse(iso);
  return p === null ? Number.NaN : Math.round(Date.UTC(p.y, p.m - 1, p.d) / DAY_MS);
}

function short(p: Ymd): string {
  return `${MONTHS[p.m - 1]} ${p.d}`;
}

// "Dec 24 – 30", "Dec 28 – Jan 3", "Jan 3 – 5, 2027" (the year shows when it is not the current one) and, across a year
// boundary, "Dec 28, 2026 – Jan 3, 2027". A one-day trip is "Dec 24".
export function formatRange(start: string, end: string, today: string): string {
  const a = parse(start);
  const b = parse(end);
  const t = parse(today);
  if (a === null || b === null || t === null) {
    return `${start} – ${end}`;
  }
  if (a.y !== b.y) {
    return `${short(a)}, ${a.y} – ${short(b)}, ${b.y}`;
  }
  const year = a.y === t.y ? "" : `, ${a.y}`;
  if (start === end) {
    return `${short(a)}${year}`;
  }
  return a.m === b.m ? `${short(a)} – ${b.d}${year}` : `${short(a)} – ${short(b)}${year}`;
}

export function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

// Inclusive: a trip that starts and ends on the same day is 1 day.
export function dayCount(start: string, end: string): number {
  return dayNumber(end) - dayNumber(start) + 1;
}

export const tripCount = (n: number) => plural(n, "trip", "trips");
export const dayLabel = (n: number) => plural(n, "day", "days");

export type TripPhase = "past" | "now" | "upcoming";

export function tripPhase(start: string, end: string, today: string): TripPhase {
  if (end < today) {
    return "past";
  }
  return start <= today ? "now" : "upcoming";
}

// The chip for a trip that starts after today: "in N days" for 1-29 days (soon), else whole months. Month rule for 30
// days or more: months = max(1, round(days / 30)), so 30-44 days is "in 1 month" and 45-59 days is "in 2 months".
export function relativeChip(start: string, today: string): { text: string; soon: boolean } | null {
  const days = dayNumber(start) - dayNumber(today);
  if (!(days >= 1)) {
    return null;
  }
  if (days < 30) {
    return { text: `in ${plural(days, "day", "days")}`, soon: true };
  }
  const months = Math.max(1, Math.round(days / 30));
  return { text: `in ${plural(months, "month", "months")}`, soon: false };
}

function isoOf(dayNum: number): string {
  const d = new Date(dayNum * DAY_MS);
  return `${String(d.getUTCFullYear()).padStart(4, "0")}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function addDays(iso: string, n: number): string {
  return isoOf(dayNumber(iso) + n);
}

// Every date from start to end inclusive; empty when either is malformed or end is before start.
export function tripDays(start: string, end: string): string[] {
  const n = dayCount(start, end);
  if (!(n >= 1)) {
    return [];
  }
  return Array.from({ length: n }, (_, i) => addDays(start, i));
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// "Jun 6"
export function shortLabel(iso: string): string {
  const p = parse(iso);
  return p === null ? iso : short(p);
}

// "Sat, Jun 5"
export function dayShortLabel(iso: string): string {
  const p = parse(iso);
  if (p === null) {
    return iso;
  }
  return `${WEEKDAYS[new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay()]}, ${short(p)}`;
}

type Clock = { h: number; min: number };

function parseClock(hhmm: string): Clock | null {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (m === null || Number(m[1]) > 23 || Number(m[2]) > 59) {
    return null;
  }
  return { h: Number(m[1]), min: Number(m[2]) };
}

function meridiem(c: Clock): string {
  return c.h < 12 ? "AM" : "PM";
}

function clock12(c: Clock): string {
  return `${c.h % 12 === 0 ? 12 : c.h % 12}:${pad(c.min)}`;
}

// "15:00" -> "3:00 PM"
export function timeLabel(hhmm: string): string {
  const c = parseClock(hhmm);
  return c === null ? hhmm : `${clock12(c)} ${meridiem(c)}`;
}

// "16:00","18:00" -> "4:00 – 6:00 PM"; across noon the first time keeps its own AM/PM.
export function timeRangeLabel(from: string, to: string): string {
  const a = parseClock(from);
  const b = parseClock(to);
  if (a === null || b === null) {
    return `${from} – ${to}`;
  }
  const first = meridiem(a) === meridiem(b) ? clock12(a) : `${clock12(a)} ${meridiem(a)}`;
  return `${first} – ${clock12(b)} ${meridiem(b)}`;
}

function partOf(parts: Intl.DateTimeFormatPart[], type: string): number {
  return Number(parts.find((p) => p.type === type)?.value);
}

// Milliseconds the zone is ahead of UTC at the instant `ms`.
function zoneOffset(ms: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(ms));
  const asUTC = Date.UTC(
    partOf(parts, "year"),
    partOf(parts, "month") - 1,
    partOf(parts, "day"),
    partOf(parts, "hour"),
    partOf(parts, "minute"),
    partOf(parts, "second"),
  );
  return asUTC - Math.floor(ms / 1000) * 1000;
}

// Epoch ms of a wall-clock date and time in an IANA zone. The offset is looked up at the guess and again at the
// corrected instant, which settles both DST transition days. NaN for a malformed date, time or zone.
export function zonedInstant(date: string, time: string, zone: string): number {
  const p = parse(date);
  const c = parseClock(time);
  if (p === null || c === null) {
    return Number.NaN;
  }
  try {
    const wall = Date.UTC(p.y, p.m - 1, p.d, c.h, c.min);
    const first = wall - zoneOffset(wall, zone);
    return wall - zoneOffset(first, zone);
  } catch {
    return Number.NaN;
  }
}

// "America/Los_Angeles" reads as "America/Los Angeles".
export function zoneLabel(zone: string): string {
  return zone.replace(/_/g, " ");
}
