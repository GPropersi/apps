// The item dialog's form model: pure functions, no React. Every value is kept as typed (a string), nothing is cleared
// when the type or the "When" mode changes, and a field the current type or mode hides is left out of validation, of
// the request and of the dirty comparison. The rules mirror the server's parseItem.
import { parse as parseISO, shortLabel, zonedInstant } from "./dates";
import { SLOTS } from "./api";
import type { CustomType, Failure, Item, ItemInput, ItemType, Slot, Trip } from "./api";
import { failureText } from "./messages";
import { knownZone } from "./zones";

export type TimeMode = "exact" | "slot" | "any";

export type ItemField =
  | "type"
  | "title"
  | "start_date"
  | "start_time"
  | "slot"
  | "end_date"
  | "end_time"
  | "time_zone"
  | "end_time_zone"
  | "link"
  | "details";

export type ItemForm = {
  type: ItemType;
  customTypeId: number | null;
  title: string;
  startDate: string;
  startTime: string;
  slot: Slot | "";
  timeMode: TimeMode;
  // Stay check-out / travel arrival date.
  endDate: string;
  endTime: string;
  timeZone: string;
  endTimeZone: string;
  // A stored end date on a type that shows no end date (kept and sent back unchanged, never edited here).
  keptEndDate: string | null;
  confirmationNumber: string;
  address: string;
  link: string;
  cost: string;
  notes: string;
};

export type ItemErrors = Partial<Record<ItemField, string>>;

export const MAX_TITLE = 120;
export const MAX_CONFIRMATION = 100;
export const MAX_ADDRESS = 300;
export const MAX_COST = 50;
export const MAX_NOTES = 2000;
export const MAX_LINK_BYTES = 2000;

const CLOCK_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isRange(type: ItemType): boolean {
  return type === "stay" || type === "travel";
}

export function emptyForm(trip: Trip, date?: string): ItemForm {
  return {
    type: "activity",
    customTypeId: null,
    title: "",
    startDate: date ?? trip.start_date,
    startTime: "",
    slot: "",
    timeMode: "any",
    endDate: "",
    endTime: "",
    timeZone: trip.time_zone,
    endTimeZone: trip.time_zone,
    keptEndDate: null,
    confirmationNumber: "",
    address: "",
    link: "",
    cost: "",
    notes: "",
  };
}

export function formFromItem(item: Item, tripZone: string): ItemForm {
  const zone = item.time_zone !== "" ? item.time_zone : tripZone;
  const range = isRange(item.type);
  let timeMode: TimeMode = "any";
  if (item.slot !== null) {
    timeMode = "slot";
  } else if (item.start_time !== null || item.end_time !== null) {
    timeMode = "exact";
  }
  return {
    type: item.type,
    customTypeId: item.custom_type_id,
    title: item.title,
    startDate: item.start_date,
    startTime: item.start_time ?? "",
    slot: item.slot ?? "",
    timeMode,
    endDate: range ? (item.end_date ?? "") : "",
    endTime: item.end_time ?? "",
    timeZone: zone,
    endTimeZone: item.end_time_zone ?? zone,
    keptEndDate: range ? null : item.end_date,
    confirmationNumber: item.confirmation_number,
    address: item.address,
    link: item.link,
    cost: item.cost,
    notes: item.notes,
  };
}

// The fields on screen for this type and mode, in the order the dialog shows them.
export function fieldOrder(form: Pick<ItemForm, "type" | "timeMode">): ItemField[] {
  if (form.type === "travel") {
    return ["type", "title", "start_date", "start_time", "time_zone", "end_date", "end_time", "end_time_zone", "link", "details"];
  }
  if (form.type === "stay") {
    return ["type", "title", "start_date", "start_time", "end_date", "end_time", "time_zone", "link", "details"];
  }
  if (form.timeMode === "exact") {
    return ["type", "title", "start_date", "start_time", "end_time", "time_zone", "link", "details"];
  }
  if (form.timeMode === "slot") {
    return ["type", "title", "start_date", "slot", "link", "details"];
  }
  return ["type", "title", "start_date", "link", "details"];
}

export function visibleFields(form: Pick<ItemForm, "type" | "timeMode">): ReadonlySet<ItemField> {
  return new Set(fieldOrder(form));
}

// What the dirty comparison reads: a fixed-length vector in which every hidden field is "", so a clean form stays
// clean when a mode or type is switched and switched back, and typing into a field that is then hidden changes nothing.
export function dirtyValues(form: ItemForm): string[] {
  const v = visibleFields(form);
  const show = (f: ItemField, value: string) => (v.has(f) ? value : "");
  return [
    form.type,
    form.type === "custom" ? String(form.customTypeId ?? "") : "",
    form.title,
    form.startDate,
    isRange(form.type) ? "" : form.timeMode,
    show("start_time", form.startTime),
    show("slot", form.slot),
    show("end_date", form.endDate),
    show("end_time", form.endTime),
    show("time_zone", form.timeZone),
    show("end_time_zone", form.endTimeZone),
    form.confirmationNumber,
    form.address,
    form.link,
    form.cost,
    form.notes,
  ];
}

function orNull(s: string): string | null {
  return s === "" ? null : s;
}

export function inputFromForm(form: ItemForm): ItemInput {
  const range = isRange(form.type);
  const exact = range || form.timeMode === "exact";
  const slotted = !range && form.timeMode === "slot" && form.slot !== "";
  return {
    type: form.type,
    custom_type_id: form.type === "custom" ? form.customTypeId : null,
    title: form.title.trim(),
    start_date: form.startDate,
    start_time: exact ? orNull(form.startTime) : null,
    slot: slotted && form.slot !== "" ? form.slot : null,
    time_zone: form.timeZone,
    end_date: range ? orNull(form.endDate) : form.keptEndDate,
    end_time: exact ? orNull(form.endTime) : null,
    end_time_zone: form.type === "travel" ? (form.endTimeZone !== "" ? form.endTimeZone : form.timeZone) : null,
    confirmation_number: form.confirmationNumber,
    address: form.address,
    link: form.link,
    cost: form.cost,
    notes: form.notes,
  };
}

function runes(s: string): number {
  return Array.from(s).length;
}

function utf8Bytes(s: string): number {
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
}

function absoluteWebLink(s: string): boolean {
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && u.host !== "";
  } catch {
    return false;
  }
}

export function linkOk(s: string): boolean {
  return s === "" || (utf8Bytes(s) <= MAX_LINK_BYTES && absoluteWebLink(s));
}

type DetailKey = "confirmationNumber" | "address" | "cost" | "notes";
const DETAIL_LIMITS: { key: DetailKey; max: number; label: string }[] = [
  { key: "confirmationNumber", max: MAX_CONFIRMATION, label: "Confirmation number" },
  { key: "address", max: MAX_ADDRESS, label: "Address" },
  { key: "cost", max: MAX_COST, label: "Cost" },
  { key: "notes", max: MAX_NOTES, label: "Notes" },
];

// The first booking detail over its limit, in the order the dialog shows them.
export function overlongDetail(form: Pick<ItemForm, DetailKey>): { key: DetailKey; message: string } | null {
  for (const d of DETAIL_LIMITS) {
    if (runes(form[d.key]) > d.max) {
      return { key: d.key, message: `${d.label} can be at most ${d.max} characters.` };
    }
  }
  return null;
}

function validDate(d: string): boolean {
  const p = parseISO(d);
  return p !== null && p.y >= 1900 && p.y <= 2200;
}

function inTrip(d: string, trip: Pick<Trip, "start_date" | "end_date">): boolean {
  return d >= trip.start_date && d <= trip.end_date;
}

function tripWindow(trip: Pick<Trip, "start_date" | "end_date">): string {
  return `Choose a date from ${shortLabel(trip.start_date)} to ${shortLabel(trip.end_date)}.`;
}

// The message for a date that is empty, malformed or outside the trip, else "".
function dateProblem(d: string, trip: Pick<Trip, "start_date" | "end_date">, empty: string): string {
  if (d === "") {
    return empty;
  }
  if (!validDate(d)) {
    return failureText("invalid_date");
  }
  return inTrip(d, trip) ? "" : tripWindow(trip);
}

function clockOk(s: string): boolean {
  return CLOCK_RE.test(s);
}

export function validateForm(form: ItemForm, trip: Trip, types: CustomType[]): ItemErrors {
  const e: ItemErrors = {};
  const v = visibleFields(form);
  const range = isRange(form.type);

  if (form.type === "custom" && !types.some((t) => t.id === form.customTypeId)) {
    e.type = "Pick a type.";
  }
  const titleLen = runes(form.title.trim());
  if (titleLen < 1 || titleLen > MAX_TITLE) {
    e.title = failureText("invalid_title");
  }

  const startProblem = dateProblem(form.startDate, trip, form.type === "stay" ? "Choose a check-in date." : "Choose a date.");
  if (startProblem !== "") {
    e.start_date = startProblem;
  } else if (!range && form.keptEndDate !== null && form.keptEndDate < form.startDate) {
    e.start_date = `The start date can't be after this plan's end date, ${shortLabel(form.keptEndDate)}.`;
  }
  const startOk = e.start_date === undefined;

  // Times and zones. Hidden fields are skipped.
  if (v.has("start_time")) {
    if (form.startTime === "" && !range) {
      e.start_time = "Enter a start time.";
    } else if (form.startTime !== "" && !clockOk(form.startTime)) {
      e.start_time = failureText("invalid_time");
    } else if (form.type === "travel" && form.startTime === "" && form.endTime !== "") {
      e.start_time = "Enter a departure time too, or clear the arrival time.";
    }
  }
  if (v.has("end_time") && form.endTime !== "" && !clockOk(form.endTime)) {
    e.end_time = failureText("invalid_time");
  }
  if (v.has("time_zone") && !knownZone(form.timeZone)) {
    e.time_zone = failureText("invalid_zone");
  }
  if (v.has("end_time_zone") && form.endTimeZone !== "" && !knownZone(form.endTimeZone)) {
    e.end_time_zone = failureText("invalid_zone");
  }
  if (v.has("slot") && !SLOTS.some((s) => s === form.slot)) {
    e.slot = failureText("invalid_slot");
  }

  if (form.type === "stay") {
    const p = dateProblem(form.endDate, trip, "Choose a check-out date.");
    if (p !== "") {
      e.end_date = p;
    } else if (startOk && form.endDate <= form.startDate) {
      e.end_date = "Check-out must be after check-in.";
    }
  } else if (form.type === "travel") {
    if (form.endDate !== "") {
      const p = dateProblem(form.endDate, trip, "");
      if (p !== "") {
        e.end_date = p;
      } else if (startOk && form.endDate < form.startDate) {
        e.end_date = "The arrival date can't be before the departure date.";
      }
    }
    if (
      e.end_date === undefined &&
      startOk &&
      e.start_time === undefined &&
      e.end_time === undefined &&
      e.time_zone === undefined &&
      e.end_time_zone === undefined &&
      form.startTime !== "" &&
      form.endTime !== ""
    ) {
      const arrive = zonedInstant(form.endDate !== "" ? form.endDate : form.startDate, form.endTime, form.endTimeZone !== "" ? form.endTimeZone : form.timeZone);
      const depart = zonedInstant(form.startDate, form.startTime, form.timeZone);
      if (!(arrive > depart)) {
        e.end_date = "Arrival must be after departure.";
      }
    }
  } else if (
    v.has("end_time") &&
    form.endTime !== "" &&
    e.end_time === undefined &&
    e.start_time === undefined &&
    (form.keptEndDate === null || form.keptEndDate === form.startDate) &&
    form.endTime <= form.startTime
  ) {
    e.end_time = "The end time must be after the start time.";
  }

  if (!linkOk(form.link)) {
    e.link = failureText("invalid_link");
  }
  const long = overlongDetail(form);
  if (long !== null) {
    e.details = long.message;
  }
  return e;
}

// The first field with an error, in the order the dialog shows them.
export function firstErrorField(form: ItemForm, errors: ItemErrors): ItemField | null {
  return fieldOrder(form).find((f) => errors[f] !== undefined) ?? null;
}

function dateBad(d: string, trip: Pick<Trip, "start_date" | "end_date">): boolean {
  return !validDate(d) || !inTrip(d, trip);
}

// Which dialog field a server failure belongs to, from the input that was sent, or null when it is not a field error.
export function itemFieldFor(kind: Failure["kind"], input: ItemInput, trip: Pick<Trip, "start_date" | "end_date">): ItemField | null {
  switch (kind) {
    case "invalid_type":
      return "type";
    case "invalid_title":
      return "title";
    case "invalid_time":
      return "start_time";
    case "invalid_slot":
      return "slot";
    case "invalid_link":
      return "link";
    case "invalid_detail":
      return "details";
    case "invalid_range":
      if (input.type === "stay" || input.type === "travel") {
        return "end_date";
      }
      if (input.end_date !== null && input.end_date < input.start_date) {
        return "start_date";
      }
      return "end_time";
    case "invalid_date":
    case "outside_trip_dates":
      if (dateBad(input.start_date, trip)) {
        return "start_date";
      }
      if ((input.type === "stay" || input.type === "travel") && input.end_date !== null && dateBad(input.end_date, trip)) {
        return "end_date";
      }
      return "start_date";
    case "invalid_zone":
      if (!knownZone(input.time_zone)) {
        return "time_zone";
      }
      if (input.type === "travel" && input.end_time_zone !== null && !knownZone(input.end_time_zone)) {
        return "end_time_zone";
      }
      return "time_zone";
    default:
      return null;
  }
}
