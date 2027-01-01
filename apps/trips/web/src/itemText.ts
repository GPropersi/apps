// Plain-text descriptions of an item (or of what the form would send) for the conflict comparison table.
import type { CustomType, ItemInput } from "./api";
import { formatRange, shortLabel, timeLabel } from "./dates";
import { zoneLabel } from "./zones";
import type { CompareRow } from "./editing";
import { builtinInfo } from "./typeInfo";

const NONE = "–";

export function typeName(x: Pick<ItemInput, "type" | "custom_type_id">, types: CustomType[]): string {
  if (x.type !== "custom") {
    return builtinInfo(x.type).name;
  }
  return types.find((t) => t.id === x.custom_type_id)?.name ?? "Custom (removed)";
}

export function dateText(x: Pick<ItemInput, "start_date" | "end_date">): string {
  if (x.start_date === "") {
    return NONE;
  }
  return x.end_date !== null && x.end_date !== x.start_date ? formatRange(x.start_date, x.end_date, x.start_date) : shortLabel(x.start_date);
}

export function timeText(x: Pick<ItemInput, "start_time" | "end_time" | "slot">): string {
  if (x.slot !== null) {
    return x.slot.charAt(0).toUpperCase() + x.slot.slice(1);
  }
  if (x.start_time !== null && x.end_time !== null) {
    return `${timeLabel(x.start_time)} – ${timeLabel(x.end_time)}`;
  }
  if (x.start_time !== null) {
    return timeLabel(x.start_time);
  }
  if (x.end_time !== null) {
    return `until ${timeLabel(x.end_time)}`;
  }
  return "Any time";
}

export function zoneText(x: Pick<ItemInput, "start_time" | "end_time" | "time_zone" | "end_time_zone">): string {
  if (x.start_time === null && x.end_time === null) {
    return NONE;
  }
  if (x.end_time_zone !== null && x.end_time_zone !== x.time_zone) {
    return `${zoneLabel(x.time_zone)} to ${zoneLabel(x.end_time_zone)}`;
  }
  return zoneLabel(x.time_zone);
}

const DETAILS: { label: string; key: "confirmation_number" | "address" | "link" | "cost" | "notes" }[] = [
  { label: "Confirmation number", key: "confirmation_number" },
  { label: "Address", key: "address" },
  { label: "Link", key: "link" },
  { label: "Cost", key: "cost" },
  { label: "Notes", key: "notes" },
];

// Type, title, date(s), time and zone(s) always; each booking detail only when it differs.
export function itemCompareRows(mine: ItemInput, theirs: ItemInput, types: CustomType[]): CompareRow[] {
  const rows: CompareRow[] = [
    { label: "Type", yours: typeName(mine, types), theirs: typeName(theirs, types) },
    { label: "Title", yours: mine.title, theirs: theirs.title },
    { label: "Date", yours: dateText(mine), theirs: dateText(theirs) },
    { label: "Time", yours: timeText(mine), theirs: timeText(theirs) },
    { label: "Time zone", yours: zoneText(mine), theirs: zoneText(theirs) },
  ];
  for (const d of DETAILS) {
    if (mine[d.key] !== theirs[d.key]) {
      rows.push({ label: d.label, yours: mine[d.key] === "" ? NONE : mine[d.key], theirs: theirs[d.key] === "" ? NONE : theirs[d.key] });
    }
  }
  return rows;
}
