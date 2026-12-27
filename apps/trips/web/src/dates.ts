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

// "America/Los_Angeles" reads as "America/Los Angeles".
export function zoneLabel(zone: string): string {
  return zone.replace(/_/g, " ");
}
