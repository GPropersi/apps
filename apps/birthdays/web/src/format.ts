import { ANNIVERSARY_KIND_ID, BIRTHDAY_KIND_ID, DEFAULT_SEND_HOUR, DEFAULT_TIME_ZONE, OTHER_KINDS_ID } from "./api";
import type { Birthday, Destination, Settings } from "./api";
import { daysUntil, formatDate, nextOccurrence, observedDay, parseDate, shortDate, weekdayShort } from "./dates";

// 0..23 on a 12-hour clock: 0 and 12 read as 12.
export function hour12(h: number): number {
  return h % 12 === 0 ? 12 : h % 12;
}

// The name of a push device in text: the name, plus " (code)" only when another push device in `all` has the same name
// (ignoring case). Discord and webhook rows keep their plain label.
export function rowName(d: Destination, all: Destination[]): string {
  if (d.kind !== "webpush") {
    return d.label;
  }
  const lower = d.label.toLowerCase();
  const clash = all.some((o) => o.id !== d.id && o.kind === "webpush" && o.label.toLowerCase() === lower);
  return clash ? `${d.label} (${d.hint})` : d.label;
}

// "Discord: label", "Webhook: label" or "Device: name" (with the code only when another push device has the same name).
export function destLabel(d: Destination, all: Destination[]): string {
  if (d.kind === "webpush") {
    return `Device: ${rowName(d, all)}`;
  }
  return `${d.kind === "discord" ? "Discord" : "Webhook"}: ${d.label}`;
}

// "9 AM" / "12 PM" label for an hour 0..23.
export function hourLabel(h: number): string {
  return `${hour12(h)} ${h < 12 ? "AM" : "PM"}`;
}

export const HOURS: number[] = Array.from({ length: 24 }, (_, i) => i);

// "Sent at 7am Pacific" for the viewer's own send hour and zone; null settings read as the defaults. A non-null `hourOverride`
// (a per-date override) replaces the settings hour.
export function sentAtText(settings: Settings | null, hourOverride?: number | null): string {
  const base = settings === null ? DEFAULT_SEND_HOUR : settings.send_hour;
  const hour = hourOverride ?? base;
  const zone = settings === null ? DEFAULT_TIME_ZONE : settings.time_zone;
  const clock = `${hour12(hour)}${hour < 12 ? "am" : "pm"}`;
  const zoneText = zone === DEFAULT_TIME_ZONE ? "Pacific" : `${zone.replace(/_/g, " ")} time`;
  return `Sent at ${clock} ${zoneText}`;
}

export type Dated = { b: Birthday; occ: string; days: number };

const collator = new Intl.Collator("en", { sensitivity: "base" });

export function compareNames(a: string, b: string): number {
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

// One Dated per input. A passed one-off carries its own date as `occ` and a negative `days`; nothing else is negative.
export function withDates(list: Birthday[], today: string): Dated[] {
  return list.map((b) => {
    const next = nextOccurrence(b.month, b.day, b.year, b.yearly, today);
    const ownYear = b.year ?? parseDate(today).y - 1;
    const own = formatDate(ownYear, b.month, observedDay(b.month, b.day, ownYear));
    const occ = next ?? own;
    return { b, occ, days: daysUntil(today, occ) };
  });
}

// The one "passed" predicate: a one-off whose date is before today. Never test `days < 0` alone (the calendar builds
// Dated values for past days of yearly dates).
export function isPassed(d: Dated): boolean {
  return !d.b.yearly && d.days < 0;
}

// Upcoming (including a one-off dated today) and past (newest first).
export function splitPast(list: Dated[]): { upcoming: Dated[]; past: Dated[] } {
  const upcoming = list.filter((d) => !isPassed(d));
  const past = list
    .filter(isPassed)
    .sort((a, b) => (a.occ > b.occ ? -1 : a.occ < b.occ ? 1 : compareNames(a.b.name, b.b.name)));
  return { upcoming, past };
}

// 1st, 2nd, 3rd, 4th, 11th, 12th, 13th, 21st ... (mirrors Go's ordinal).
export function ordinal(n: number): string {
  const r100 = n % 100;
  if (r100 >= 11 && r100 <= 13) {
    return `${n}th`;
  }
  const suffix = ["th", "st", "nd", "rd"][n % 10 < 4 ? n % 10 : 0] ?? "th";
  return `${n}${suffix}`;
}

// The count reached in `occYear`: the kind-aware count N, or null with no count to show (Other kinds, a one-off, no
// year, N < 1).
function countOf(b: Birthday, occYear: number): number | null {
  if (!b.yearly || b.year === null || b.kind.id === OTHER_KINDS_ID) {
    return null;
  }
  const n = occYear - b.year;
  return n >= 1 ? n : null;
}

// "turns N" (Birthday), "Nth anniversary" (Anniversary), "Nth <Kind>" (custom kind), else null.
export function countLabel(b: Birthday, occYear: number): string | null {
  const n = countOf(b, occYear);
  if (n === null) {
    return null;
  }
  if (b.kind.id === BIRTHDAY_KIND_ID) {
    return `turns ${n}`;
  }
  if (b.kind.id === ANNIVERSARY_KIND_ID) {
    return `${ordinal(n)} anniversary`;
  }
  return `${ordinal(n)} ${b.kind.name}`;
}

// The Upcoming hero's title: "<name>'s birthday", "<name>'s 35th anniversary", "<name>'s 3rd <Kind>", or just the name
// for Other kinds, one-offs and dates with no count.
export function heroTitle(b: Birthday, occYear: number): string {
  const n = countOf(b, occYear);
  if (n === null) {
    return b.kind.id === BIRTHDAY_KIND_ID && b.yearly ? `${b.name}'s birthday` : b.name;
  }
  if (b.kind.id === BIRTHDAY_KIND_ID) {
    return `${b.name}'s birthday`;
  }
  if (b.kind.id === ANNIVERSARY_KIND_ID) {
    return `${b.name}'s ${ordinal(n)} anniversary`;
  }
  return `${b.name}'s ${ordinal(n)} ${b.kind.name}`;
}

export function sortUpcoming(list: Dated[]): Dated[] {
  return list.slice().sort((a, b) => (a.occ < b.occ ? -1 : a.occ > b.occ ? 1 : compareNames(a.b.name, b.b.name)));
}

export function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

// "Today", "Tomorrow", "in N days" under 7, "N days" under 60, else "N months".
export function whenText(days: number): string {
  if (days <= 0) {
    return "Today";
  }
  if (days === 1) {
    return "Tomorrow";
  }
  if (days < 7) {
    return `in ${days} days`;
  }
  if (days < 60) {
    return `${days} days`;
  }
  return `${Math.round(days / 30.44)} months`;
}

export function chipClass(days: number): string {
  return days <= 0 ? "chip today" : days <= 7 ? "chip soon" : "chip";
}

// The part of the owner's email before the "@".
export function ownerName(b: Birthday): string {
  return b.owner_email.split("@")[0] ?? b.owner_email;
}

// True for a Feb 29 birthday observed on another day (Feb 28) on `date`.
export function isObservedEarly(b: Birthday, date: string): boolean {
  return b.month === 2 && b.day === 29 && observedDay(b.month, b.day, parseDate(date).y) !== b.day;
}

// The Feb 29 suffix on `date`, or null: "born Feb 29" for a yearly Birthday, else the neutral "observed Feb 28".
export function feb29Text(b: Birthday, date: string): string | null {
  if (!isObservedEarly(b, date)) {
    return null;
  }
  return b.yearly && b.kind.id === BIRTHDAY_KIND_ID ? "born Feb 29" : "observed Feb 28";
}

// "Wkd, Mon D - turns N - born Feb 29" (joined with a middle dot); a one-off shows "one-off" instead of a count.
export function metaText(d: Dated): string {
  const parts = [`${weekdayShort(d.occ)}, ${shortDate(d.occ)}`];
  const count = d.b.yearly ? countLabel(d.b, parseDate(d.occ).y) : "one-off";
  if (count !== null) {
    parts.push(count);
  }
  const feb = feb29Text(d.b, d.occ);
  if (feb !== null) {
    parts.push(feb);
  }
  return parts.join(" · ");
}

// "from X" for a birthday someone shared with you, null for your own; the row shows it on its own meta line.
export function fromText(b: Birthday): string | null {
  return b.is_mine ? null : `from ${ownerName(b)}`;
}

// "Added Sam · Birthday · Nov 14, in 5 days." A one-off that has already passed names its full date and where it went.
export function addedText(b: Birthday, today: string): string {
  const d = withDates([b], today)[0];
  if (d === undefined) {
    return `Added ${b.name}.`;
  }
  const head = `Added ${b.name} · ${b.kind.name} · `;
  if (isPassed(d)) {
    return `${head}${shortDate(d.occ)}, ${parseDate(d.occ).y}. It has passed, so it is under Past (no reminders are sent).`;
  }
  const when = d.days === 0 ? "today" : d.days === 1 ? "tomorrow" : `in ${d.days} days`;
  return `${head}${shortDate(d.occ)}, ${when}.`;
}

// How a shared date's kind was chosen for the viewer: "name" (their same-named custom kind), "other" (the Other kinds
// fallback), or "none" (own date, an explicit re-file, a built-in owner kind, or filed under Other kinds by the owner).
export function kindMatch(b: Birthday): "none" | "name" | "other" {
  if (b.is_mine || b.kind_source !== "default" || b.owner_kind_name === "") {
    return "none";
  }
  if (b.kind.id === OTHER_KINDS_ID) {
    return b.owner_kind_name !== b.kind.name ? "other" : "none";
  }
  return b.kind.built_in === false ? "name" : "none";
}

// No usable place to send a reminder: no ntfy and no non-stale destination. "stale" when destinations exist but all
// are stale, "none" when there are none.
export function noDestination(s: Settings | null): "none" | "stale" | null {
  if (s === null || s.ntfy || s.destinations - s.stale_destinations > 0) {
    return null;
  }
  return s.destinations > 0 ? "stale" : "none";
}
