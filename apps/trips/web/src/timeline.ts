// Pure layout logic for the trip page: which rows fall on which day, which overlap, and which nights have nowhere to
// stay. No React, no fetching; buildTimeline only reads the TripView it is given.

import type { Choice, Idea, Item, Slot, TripView } from "./api";
import { isLiveChoice, partOfDay } from "./choices";
import type { PartOfDay } from "./choices";
import { shortLabel, timeLabel, timeRangeLabel, tripDays, zonedInstant } from "./dates";

type RowKind = "item" | "checkin" | "checkout" | "fork";
// One option of a fork: the plan, its time label, the titles it overlaps with outside the choice and its own ideas.
export type ForkOption = { item: Item; label: string; overlaps: string[]; ideas: Idea[] };
// A live choice drawn as one row: its options in timeline order.
export type Fork = { choice: Choice; part: PartOfDay; options: ForkOption[] };
// ideas: the ideas attached to the row's item. Only an item row or a stay's check-in row carries them, never a check-out.
// A fork row takes the first option as its item and carries its options (and their ideas) in `fork`.
export type Row = { kind: RowKind; item: Item; overlaps: string[]; label: string; ideas: Idea[]; fork: Fork | null };

// index is 1-based for a trip day. The trailing group of rows that fall outside the trip's dates has outside true,
// index 0, gapAfter false, and the date of its earliest row or day idea. dayIdeas are the ideas attached to the day.
export type Day = { date: string; index: number; rows: Row[]; dayIdeas: Idea[]; gapAfter: boolean; outside: boolean };

const SLOT_MINUTES: Record<Slot, number> = { morning: 9 * 60, afternoon: 13 * 60, evening: 18 * 60 };
const SLOT_NAMES: Record<Slot, string> = { morning: "Morning", afternoon: "Afternoon", evening: "Evening" };
const ANY_TIME = "Any time";

type Placed = { date: string; key: number; row: Row };

function minutes(hhmm: string): number {
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
}

// "Asia/Tokyo" -> "Tokyo", "America/Argentina/Buenos_Aires" -> "Buenos Aires".
export function zoneCity(zone: string): string {
  return (zone.split("/").pop() ?? zone).replace(/_/g, " ");
}

// Sort key within a day: checkout with no time first, timed rows by minute, a slot row after a timed row at the same
// minute, untimed rows last.
function sortKey(row: Row): number {
  const { item } = row;
  if (row.kind === "checkout") {
    return item.end_time === null ? -1 : minutes(item.end_time) * 2;
  }
  if (row.kind === "checkin" && item.start_time === null) {
    return Number.MAX_SAFE_INTEGER;
  }
  if (item.start_time !== null) {
    return minutes(item.start_time) * 2;
  }
  return item.slot !== null ? SLOT_MINUTES[item.slot] * 2 + 1 : Number.MAX_SAFE_INTEGER;
}

function baseLabel(row: Row): string {
  const { item } = row;
  if (item.type === "travel") {
    return "";
  }
  if (row.kind === "checkout") {
    return item.end_time === null ? ANY_TIME : timeLabel(item.end_time);
  }
  if (item.start_time !== null) {
    const sameDay = item.end_date === null || item.end_date === item.start_date;
    return item.end_time !== null && sameDay && row.kind === "item"
      ? timeRangeLabel(item.start_time, item.end_time)
      : timeLabel(item.start_time);
  }
  if (row.kind === "item" && item.slot !== null) {
    return SLOT_NAMES[item.slot];
  }
  return ANY_TIME;
}

function labelFor(row: Row, tripZone: string): string {
  const base = baseLabel(row);
  if (base === "" || row.item.time_zone === tripZone) {
    return base;
  }
  return `${base} (${zoneCity(row.item.time_zone)})`;
}

const PLAIN: Pick<Row, "kind" | "overlaps" | "label" | "ideas" | "fork"> = { kind: "item", overlaps: [], label: "", ideas: [], fork: null };

// A plan's timeline position within its day (the same key the timeline sorts by) and its time text, for lists that
// show plans outside a timeline row (the choice dialog).
export function itemSortKey(item: Item): number {
  return sortKey({ ...PLAIN, item });
}

export function itemTimeLabel(item: Item, tripZone: string): string {
  return labelFor({ ...PLAIN, item }, tripZone);
}

function makeRows(item: Item, tripZone: string): Placed[] {
  const specs: { date: string; kind: RowKind }[] =
    item.type === "stay"
      ? [
          { date: item.start_date, kind: "checkin" },
          { date: item.end_date ?? item.start_date, kind: "checkout" },
        ]
      : [{ date: item.start_date, kind: "item" }];
  return specs.map(({ date, kind }) => {
    const row: Row = { kind, item, overlaps: [], label: "", ideas: [], fork: null };
    row.label = labelFor(row, tripZone);
    return { date, key: sortKey(row), row };
  });
}

const KIND_ORDER: Record<RowKind, number> = { checkout: 0, item: 1, checkin: 1, fork: 1 };

function comparePlaced(a: Placed, b: Placed): number {
  if (a.date !== b.date) {
    return a.date < b.date ? -1 : 1;
  }
  if (a.key !== b.key) {
    return a.key < b.key ? -1 : 1;
  }
  if (a.row.item.id !== b.row.item.id) {
    return a.row.item.id - b.row.item.id;
  }
  return KIND_ORDER[a.row.kind] - KIND_ORDER[b.row.kind];
}

// [start, end) in epoch ms for a timed non-stay item, or null when it has no full time range.
function instants(item: Item): [number, number] | null {
  if (item.type === "stay" || item.start_time === null || item.end_time === null) {
    return null;
  }
  const endZone = item.type === "travel" ? (item.end_time_zone ?? item.time_zone) : item.time_zone;
  const s = zonedInstant(item.start_date, item.start_time, item.time_zone);
  const e = zonedInstant(item.end_date ?? item.start_date, item.end_time, endZone);
  return Number.isFinite(s) && Number.isFinite(e) && e > s ? [s, e] : null;
}

function itemsOverlap(a: Item, b: Item): boolean {
  if (a.type === "stay" || b.type === "stay") {
    if (a.type !== "stay" || b.type !== "stay") {
      return false;
    }
    const aEnd = a.end_date ?? a.start_date;
    const bEnd = b.end_date ?? b.start_date;
    return a.start_date < bEnd && b.start_date < aEnd;
  }
  const x = instants(a);
  const y = instants(b);
  return x !== null && y !== null && x[0] < y[1] && y[0] < x[1];
}

// Fills each row's overlaps with the other items' titles, in global row order. Check-out rows stay empty. Two plans in
// the same live choice (`choiceOf`: item id to choice id) never list each other: overlapping is the point of a choice.
function markOverlaps(ordered: Placed[], choiceOf: Map<number, number>): void {
  const items = new Map<number, Item>();
  const position = new Map<number, number>();
  ordered.forEach((p, i) => {
    if (!items.has(p.row.item.id)) {
      items.set(p.row.item.id, p.row.item);
    }
    if (p.row.kind !== "checkout" && !position.has(p.row.item.id)) {
      position.set(p.row.item.id, i);
    }
  });
  const list = [...items.values()];
  for (const p of ordered) {
    if (p.row.kind === "checkout") {
      continue;
    }
    const me = p.row.item;
    const mine = choiceOf.get(me.id);
    p.row.overlaps = list
      .filter((o) => o.id !== me.id && !(mine !== undefined && choiceOf.get(o.id) === mine) && itemsOverlap(me, o))
      .sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0))
      .map((o) => o.title);
  }
}

// A night (the one that starts on `day`) is covered by a stay or by a travel item that spans it.
function nightCovered(items: Item[], day: string): boolean {
  return items.some((it) => {
    if (it.type !== "stay" && it.type !== "travel") {
      return false;
    }
    return it.end_date !== null && it.start_date <= day && day < it.end_date;
  });
}

// The line above a travel card. A time range when both ends are timed on the same day in the same zone; otherwise
// "Departs <time> (<city>) · lands <time> <date> (<city>)", leaving out each half or part the item has no data for.
// A city shows only when the two zones differ and a landing half exists; the landing half needs an end time with a
// start time, or an end date that differs from the start.
export function travelLine(item: Item): string {
  const start = item.start_time;
  const end = item.end_time;
  const zonesDiffer = (item.end_time_zone ?? item.time_zone) !== item.time_zone;
  const endZone = item.end_time_zone ?? item.time_zone;
  const datesDiffer = item.end_date !== null && item.end_date !== item.start_date;
  if (start !== null && end !== null && !datesDiffer && !zonesDiffer) {
    return timeRangeLabel(start, end);
  }
  const hasLanding = datesDiffer || (start !== null && end !== null);
  const departs = start !== null ? `Departs ${timeLabel(start)}` : ANY_TIME;
  if (!hasLanding) {
    return departs;
  }
  const departCity = start !== null && zonesDiffer ? ` (${zoneCity(item.time_zone)})` : "";
  const when = [
    end !== null ? timeLabel(end) : "",
    datesDiffer && item.end_date !== null ? shortLabel(item.end_date) : "",
  ].filter((p) => p !== "");
  const landCity = zonesDiffer ? ` (${zoneCity(endZone)})` : "";
  return `${departs}${departCity} · lands ${when.join(" ")}${landCity}`;
}

// How the stay band draws beside a row: it starts at a check-in, continues through every row, and ends at the
// check-out. Bands do not nest: while stays overlap, the latest check-in draws the shared range.
export type Band = { state: "none" | "start" | "on" | "end"; label: string };
export type DayBands = { head: Band; rows: Band[]; tail: Band };

const NO_BAND: Band = { state: "none", label: "" };
const ON_BAND: Band = { state: "on", label: "" };

export function bandsFor(days: Day[]): DayBands[] {
  const active: Item[] = [];
  return days.map((day) => {
    const head = active.length > 0 ? ON_BAND : NO_BAND;
    const rows = day.rows.map((row): Band => {
      if (row.kind === "checkin") {
        active.push(row.item);
        return { state: "start", label: row.item.title };
      }
      if (row.kind === "checkout") {
        const at = active.findIndex((it) => it.id === row.item.id);
        if (at < 0) {
          return NO_BAND;
        }
        active.splice(at, 1);
        // The band ends only when no other stay still covers the rows after this one.
        return active.length === 0 ? { state: "end", label: "" } : ON_BAND;
      }
      return active.length > 0 ? ON_BAND : NO_BAND;
    });
    return { head, rows, tail: active.length > 0 ? ON_BAND : NO_BAND };
  });
}

// Ideas keyed by the item they hang on (in view order). An idea whose item is not in the view is not keyed here.
function ideasByItem(ideas: Idea[], items: Item[]): Map<number, Idea[]> {
  const known = new Set(items.map((i) => i.id));
  const byItem = new Map<number, Idea[]>();
  for (const idea of ideas) {
    if (idea.item_id === null || !known.has(idea.item_id)) {
      continue;
    }
    byItem.set(idea.item_id, [...(byItem.get(idea.item_id) ?? []), idea]);
  }
  return byItem;
}

// The Anytime list: ideas with neither a day nor (a known) item. An idea pointing at an item the view does not hold
// falls here rather than disappearing.
export function anytimeIdeas(view: TripView): Idea[] {
  const known = new Set(view.items.map((i) => i.id));
  return view.ideas.filter((idea) => idea.day === null && (idea.item_id === null || !known.has(idea.item_id)));
}

// Replaces each live choice's option rows with one fork row at its earliest option. A choice that is not live (fewer
// than two options, options apart, a stay or travel option) leaves its plans as plain rows.
function foldForks(placed: Placed[], live: Choice[], byItem: Map<number, Idea[]>): Placed[] {
  const choiceOf = new Map<number, Choice>();
  for (const c of live) {
    c.item_ids.forEach((id) => choiceOf.set(id, c));
  }
  const first = new Set<number>();
  const options = new Map<number, Placed[]>();
  for (const p of placed) {
    const c = choiceOf.get(p.row.item.id);
    if (c === undefined) {
      continue;
    }
    options.set(c.id, [...(options.get(c.id) ?? []), p]);
  }
  for (const list of options.values()) {
    first.add(list[0].row.item.id);
  }
  return placed.flatMap((p): Placed[] => {
    const c = choiceOf.get(p.row.item.id);
    if (c === undefined) {
      return [p];
    }
    if (!first.has(p.row.item.id)) {
      return [];
    }
    const members = options.get(c.id) ?? [p];
    const fork: Fork = {
      choice: c,
      part: partOfDay(p.row.item),
      options: members.map((m) => ({ item: m.row.item, label: m.row.label, overlaps: m.row.overlaps, ideas: byItem.get(m.row.item.id) ?? [] })),
    };
    return [{ date: p.date, key: p.key, row: { ...p.row, ideas: [], fork, kind: "fork", overlaps: [] } }];
  });
}

export function buildTimeline(view: Pick<TripView, "trip" | "items" | "ideas" | "types" | "members"> & Partial<Pick<TripView, "choices">>): Day[] {
  const { trip, items, ideas } = view;
  const days = tripDays(trip.start_date, trip.end_date);
  // A choice sharing a plan with an earlier live one (an old image or a stale view) draws as plain rows.
  const taken = new Set<number>();
  const live = (view.choices ?? []).filter((c) => {
    if (!isLiveChoice(view, c) || c.item_ids.some((id) => taken.has(id))) {
      return false;
    }
    c.item_ids.forEach((id) => taken.add(id));
    return true;
  });
  const choiceOf = new Map<number, number>();
  for (const c of live) {
    c.item_ids.forEach((id) => choiceOf.set(id, c.id));
  }
  const sorted = items.flatMap((it) => makeRows(it, trip.time_zone)).sort(comparePlaced);
  markOverlaps(sorted, choiceOf);
  const byItem = ideasByItem(ideas, items);
  for (const p of sorted) {
    if (p.row.kind !== "checkout") {
      p.row.ideas = byItem.get(p.row.item.id) ?? [];
    }
  }
  const placed = foldForks(sorted, live, byItem);
  const dayIdeas = ideas.filter((idea) => idea.day !== null);

  const inTrip = new Set(days);
  const out: Day[] = days.map((date, i) => ({
    date,
    index: i + 1,
    rows: placed.filter((p) => p.date === date).map((p) => p.row),
    dayIdeas: dayIdeas.filter((idea) => idea.day === date),
    // A trip with no plans yet shows no missing-stay notes.
    gapAfter: items.length > 0 && i < days.length - 1 && !nightCovered(items, date),
    outside: false,
  }));
  const stray = placed.filter((p) => !inTrip.has(p.date));
  const strayIdeas = dayIdeas.filter((idea) => idea.day !== null && !inTrip.has(idea.day));
  if (stray.length > 0 || strayIdeas.length > 0) {
    const dates = [...stray.map((p) => p.date), ...strayIdeas.map((idea) => idea.day ?? "")].sort();
    out.push({ date: dates[0], index: 0, rows: stray.map((p) => p.row), dayIdeas: strayIdeas, gapAfter: false, outside: true });
  }
  return out;
}
