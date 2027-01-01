// Typed API client. Every response lands on exactly one ApiResult. The edge (Traefik errors middleware, Cloudflare
// Access) can answer with HTML for 502-504, 5xx and expired sessions, so the Content-Type is checked before any body
// is read, and nothing here ever rejects.

import { parse as parseISO } from "./dates";

// Server error codes the phone-notifications section shows by name (the code itself is never displayed).
const NOTIFY_CODES = [
  "rate_limited",
  "ntfy_not_set_up",
  "notify_unavailable",
  "destination_stale",
  "not_found",
  "too_many_destinations",
  "invalid_label",
  "invalid_url",
  "url_not_public",
] as const;
export type NotifyCode = (typeof NOTIFY_CODES)[number];

// Member-sharing codes the UI shows by name (invalid_body stays generic: the web never sends a malformed body).
const MEMBER_CODES = [
  "invalid_email",
  "invalid_role",
  "self_share",
  "member_not_found",
  "already_member",
  "draft_not_shareable",
  "too_many_members",
  "owner_fixed",
] as const;
export type MemberCode = (typeof MEMBER_CODES)[number];

// Trip, item, type and settings codes the UI shows by name. role_denied is its own Failure kind, dispatched on the JSON
// code (never on a 403 alone, which is an edge session answer when the body is not JSON).
// version_conflict, item_gone, type_in_use and dates_strand_items are not here: they carry a body, parsed in request().
const TRIP_CODES = [
  "invalid_name",
  "invalid_date",
  "invalid_dates",
  "invalid_zone",
  "too_many_trips",
  "invalid_setting",
  "invalid_display_name",
  "invalid_hour",
  "trip_not_found",
  "invalid_type",
  "invalid_title",
  "invalid_time",
  "invalid_slot",
  "invalid_range",
  "invalid_link",
  "invalid_detail",
  "invalid_icon",
  "invalid_tint",
  "outside_trip_dates",
  "too_many_items",
  "too_many_types",
  "duplicate_type",
  "too_many_ideas",
  "anchor_gone",
  "invalid_attachment",
  "undo_unavailable",
  "undo_in_choice",
  "options_not_together",
  "too_few_options",
  "too_many_options",
  "not_markable",
  "invalid_options",
  "invalid_mark",
  "too_many_todos",
  "due_before_start",
  "invalid_assignees",
  "invalid_cadence",
  "invalid_done",
  "invalid_op_id",
  "invalid_version",
] as const;
export type TripCode = (typeof TRIP_CODES)[number];

// A plan the server names when a date change would strand it.
export type ItemRef = { id: number; title: string; start_date: string; end_date: string | null };

// An idea the server names when a date change or a type delete would strand it (day is null for item and Anytime ideas).
export type IdeaRef = { id: number; title: string; day: string | null };

export type Failure =
  | { kind: "unavailable" }
  | { kind: "session_expired" }
  | { kind: "unauthenticated" }
  | { kind: "invalid_text" }
  | { kind: "generic" }
  | { kind: NotifyCode }
  | { kind: TripCode }
  | { kind: MemberCode }
  | { kind: "role_denied" }
  | { kind: "dates_strand_items"; items: ItemRef[]; ideas: IdeaRef[] }
  | { kind: "version_conflict"; current: Current | null }
  | { kind: "item_gone" }
  // An assignee is no longer a member: the emails the server names (a malformed list is empty).
  | { kind: "not_member"; emails: string[] }
  | { kind: "type_in_use"; items: ItemRef[]; ideas: IdeaRef[] }
  // From an item edit the body names the choice (`choice`, null when malformed); from a choice route it lists the
  // offending ids. Each is parsed apart, so a malformed one gives null or [] and never breaks the failure.
  | { kind: "item_in_choice"; choice: ChoiceRef | null; ids: number[] }
  | { kind: "option_gone"; ids: number[] }
  | { kind: "option_type"; ids: number[] };

// The choice an item edit was refused for: its id and the other options' titles in timeline order.
export type ChoiceRef = { id: number; titles: string[] };

export const ITEM_TYPES = ["travel", "stay", "food", "activity", "rest", "explore", "custom"] as const;
export type ItemType = (typeof ITEM_TYPES)[number];
export const SLOTS = ["morning", "afternoon", "evening"] as const;
export type Slot = (typeof SLOTS)[number];

export type Item = {
  id: number;
  type: ItemType;
  custom_type_id: number | null;
  title: string;
  start_date: string;
  start_time: string | null;
  slot: Slot | null;
  time_zone: string;
  end_date: string | null;
  end_time: string | null;
  end_time_zone: string | null;
  confirmation_number: string;
  address: string;
  link: string;
  cost: string;
  notes: string;
  version: number;
  updated_at: string;
};
export type CustomType = { id: number; name: string; icon: string; tint: number; version: number; updated_at: string };
export type TripMember = { email: string; name: string; role: TripRole };
export const IDEA_TYPES = ["food", "activity", "rest", "explore", "custom"] as const;
export type IdeaType = (typeof IDEA_TYPES)[number];

// An uncommitted maybe-plan: attached to a plan (item_id), a day (day) or neither (Anytime).
export type Idea = {
  id: number;
  type: IdeaType;
  custom_type_id: number | null;
  title: string;
  note: string;
  item_id: number | null;
  day: string | null;
  author_email: string | null;
  author_name: string | null;
  can_edit: boolean;
  version: number;
  updated_at: string;
};
export type IdeaInput = {
  title: string;
  type: IdeaType;
  custom_type_id: number | null;
  note: string;
  item_id: number | null;
  day: string | null;
};
// For an Anytime idea the caller chooses the day and slot; for a day or item idea both stay null.
export type AddToPlanInput = { start_date: string | null; slot: Slot | null };
// Two to six plans of one day and part of day, drawn as one fork. item_ids are in timeline order.
export type Choice = { id: number; version: number; item_ids: number[] };
// One person's "I'm in" on an option (an item in a choice) or an idea, as the viewer sees it.
export type MarkKind = "option" | "idea";
export type Mark = { kind: MarkKind; id: number; name: string; mine: boolean };
// A mark write's answer: that target's marks after the write.
export type MarkResult = { kind: MarkKind; id: number; marks: { name: string; mine: boolean }[] };

export const CADENCES = ["daily", "every_few_days", "weekly"] as const;
export type Cadence = (typeof CADENCES)[number];
// A person on a to-do: `mine` is true for the viewer.
export type TodoPerson = { name: string; mine: boolean };
export type TodoAssignee = TodoPerson & { email: string };
// A thing to book or buy on a trip, optionally tied to a plan (item_id). end_date is computed by the server and only
// compared with today here; cadence is stored and sent but not yet displayed.
export type Todo = {
  id: number;
  version: number;
  title: string;
  start_date: string;
  due_date: string | null;
  cadence: Cadence;
  item_id: number | null;
  end_date: string;
  assignees: TodoAssignee[];
  done: boolean;
  done_by: TodoPerson | null;
  done_at: string | null;
};
export type TodoInput = {
  title: string;
  start_date: string;
  due_date: string | null;
  item_id: number | null;
  assignees: string[];
  cadence?: Cadence;
};
// A tick's state before or after the write.
export type TickState = { done: boolean; done_by: TodoPerson | null; done_at: string | null };
// A tick's answer: the to-do's done fields after the write, the ones before it, and whether this call changed them.
export type TickAnswer = TickState & { todo_id: number; previous: TickState; applied: boolean };
export type TripView = {
  trip: Trip;
  items: Item[];
  types: CustomType[];
  members: TripMember[];
  ideas: Idea[];
  choices: Choice[];
  marks: Mark[];
  todos: Todo[];
};

// What a version_conflict's `current` can be.
type Current = Trip | Item | CustomType | Idea | Choice | Todo;

export const COLOR_SCHEMES = ["confetti", "frosting", "candle"] as const;
export type ColorScheme = (typeof COLOR_SCHEMES)[number];
export type Settings = { color_scheme: ColorScheme; display_name: string; send_hour: number; time_zone: string };

// The send-time defaults, the same as the server's (migration 00008).
export const DEFAULT_SEND_HOUR = 7;
export const DEFAULT_TIME_ZONE = "America/Los_Angeles";
const MAX_ZONE_NAME_LEN = 64;

const TRIP_ROLES = ["owner", "editor", "viewer"] as const;
export type TripRole = (typeof TRIP_ROLES)[number];
export type Trip = {
  id: number;
  name: string;
  start_date: string;
  end_date: string;
  time_zone: string;
  status: string;
  version: number;
  role: TripRole;
  updated_at: string;
};

// A conflict's `current` narrowed to a Trip (a trip write can only be answered with a trip), else null.
export function asTrip(current: Current | null): Trip | null {
  return current !== null && "time_zone" in current && "role" in current ? current : null;
}

// A conflict's `current` narrowed to an Item (an item write can only be answered with an item), else null.
export function asItem(current: Current | null): Item | null {
  return current !== null && "title" in current && "start_date" in current && "type" in current ? current : null;
}

// A conflict's `current` narrowed to a CustomType (a type write can only be answered with a type), else null.
export function asType(current: Current | null): CustomType | null {
  return current !== null && "icon" in current && "tint" in current ? current : null;
}

// A conflict's `current` narrowed to an Idea (an idea write can only be answered with an idea), else null.
export function asIdea(current: Current | null): Idea | null {
  return current !== null && "can_edit" in current && "note" in current && "author_email" in current ? current : null;
}

// A conflict's `current` narrowed to a Choice (a choice write can only be answered with a choice), else null.
export function asChoice(current: Current | null): Choice | null {
  return current !== null && "item_ids" in current && "version" in current ? current : null;
}

// A conflict's `current` narrowed to a Todo (a to-do write can only be answered with a to-do), else null.
export function asTodo(current: Current | null): Todo | null {
  return current !== null && "assignees" in current && "cadence" in current && "done" in current ? current : null;
}

export type ItemInput = {
  type: ItemType;
  custom_type_id: number | null;
  title: string;
  start_date: string;
  start_time: string | null;
  slot: Slot | null;
  time_zone: string;
  end_date: string | null;
  end_time: string | null;
  end_time_zone: string | null;
  confirmation_number: string;
  address: string;
  link: string;
  cost: string;
  notes: string;
};
export type TypeInput = { name: string; icon: string; tint: number };
export type TripInput = { name: string; start_date: string; end_date: string; time_zone: string };

// Phone state counters from /api/me and every notify write route.
export type Phone = { ntfy: boolean; destinations: number; stale_destinations: number };
export type Me = { email: string; notifs: boolean; phone: Phone | null; settings: Settings };
export type Destination = { id: number; kind: "discord" | "webhook"; label: string; hint: string; stale: boolean };

export type ApiResult<T> = { kind: "ok"; data: T } | Failure;

type Validate<T> = (body: unknown) => T | null;

const UNAVAILABLE: Failure = { kind: "unavailable" };
const GENERIC: Failure = { kind: "generic" };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isPhone(v: unknown): v is Phone {
  return (
    isRecord(v) &&
    typeof v.ntfy === "boolean" &&
    typeof v.destinations === "number" &&
    typeof v.stale_destinations === "number"
  );
}

// A write response without a usable phone is still valid: it means "phone unknown", so a one-time secret in the same
// body is never thrown away by validation.
function phoneOf(b: Record<string, unknown>): Phone | null {
  const p = b.phone;
  return isPhone(p) ? { ntfy: p.ntfy, destinations: p.destinations, stale_destinations: p.stale_destinations } : null;
}

function isDestination(v: unknown): v is Destination {
  return (
    isRecord(v) &&
    typeof v.id === "number" &&
    (v.kind === "discord" || v.kind === "webhook") &&
    typeof v.label === "string" &&
    typeof v.hint === "string" &&
    typeof v.stale === "boolean"
  );
}

// Missing or non-true `notifs` is false (fail closed); `phone` only counts when notifs is true.
export const validateMe: Validate<Me> = (b) => {
  if (!isRecord(b) || typeof b.email !== "string" || b.email === "") {
    return null;
  }
  const notifs = b.notifs === true;
  const scheme = isRecord(b.settings) ? b.settings.color_scheme : undefined;
  const name = isRecord(b.settings) ? b.settings.display_name : undefined;
  const hour = isRecord(b.settings) ? b.settings.send_hour : undefined;
  const zone = isRecord(b.settings) ? b.settings.time_zone : undefined;
  return {
    email: b.email,
    notifs,
    phone: notifs ? phoneOf(b) : null,
    settings: {
      color_scheme: colorSchemeOf(scheme),
      display_name: displayNameOf(name),
      send_hour: validHour(hour) ? hour : DEFAULT_SEND_HOUR,
      time_zone: validZoneName(zone) ? zone : DEFAULT_TIME_ZONE,
    },
  };
};

function validHour(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 23;
}

function validZoneName(v: unknown): v is string {
  return typeof v === "string" && v !== "" && v.length <= MAX_ZONE_NAME_LEN;
}

// A missing or non-string display name is '' (no name).
function displayNameOf(v: unknown): string {
  return typeof v === "string" ? v : "";
}

// An unknown or missing scheme is confetti (the server fails open the same way).
function colorSchemeOf(v: unknown): ColorScheme {
  return COLOR_SCHEMES.find((c) => c === v) ?? "confetti";
}

// The single place a trip role is assigned: anything unrecognised is a viewer (no edit or delete control).
function roleOf(v: unknown): TripRole {
  return TRIP_ROLES.find((r) => r === v) ?? "viewer";
}

function toTrip(v: unknown): Trip | null {
  if (
    !isRecord(v) ||
    typeof v.id !== "number" ||
    typeof v.name !== "string" ||
    typeof v.start_date !== "string" ||
    typeof v.end_date !== "string" ||
    typeof v.time_zone !== "string" ||
    typeof v.status !== "string" ||
    typeof v.version !== "number" ||
    typeof v.updated_at !== "string"
  ) {
    return null;
  }
  return {
    id: v.id,
    name: v.name,
    start_date: v.start_date,
    end_date: v.end_date,
    time_zone: v.time_zone,
    status: v.status,
    version: v.version,
    role: roleOf(v.role),
    updated_at: v.updated_at,
  };
}


export const validateTripList: Validate<Trip[]> = (b) => {
  if (!isRecord(b) || !Array.isArray(b.trips)) {
    return null;
  }
  const out: Trip[] = [];
  for (const t of b.trips) {
    const trip = toTrip(t);
    if (trip === null) {
      return null;
    }
    out.push(trip);
  }
  return out;
};

export const validateTripBody: Validate<Trip> = (b) => (isRecord(b) ? toTrip(b.trip) : null);

const CLOCK_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function nullableString(v: unknown): v is string | null {
  return v === null || typeof v === "string";
}

function nullableClock(v: unknown): v is string | null {
  return v === null || (typeof v === "string" && CLOCK_RE.test(v));
}

function nullableDate(v: unknown): v is string | null {
  return v === null || (typeof v === "string" && parseISO(v) !== null);
}

function toItem(v: unknown): Item | null {
  if (
    !isRecord(v) ||
    typeof v.id !== "number" ||
    !ITEM_TYPES.some((t) => t === v.type) ||
    !(v.custom_type_id === null || typeof v.custom_type_id === "number") ||
    typeof v.title !== "string" ||
    typeof v.start_date !== "string" ||
    parseISO(v.start_date) === null ||
    !nullableClock(v.start_time) ||
    !(v.slot === null || SLOTS.some((s) => s === v.slot)) ||
    typeof v.time_zone !== "string" ||
    !nullableDate(v.end_date) ||
    !nullableClock(v.end_time) ||
    !nullableString(v.end_time_zone) ||
    typeof v.confirmation_number !== "string" ||
    typeof v.address !== "string" ||
    typeof v.link !== "string" ||
    typeof v.cost !== "string" ||
    typeof v.notes !== "string" ||
    typeof v.version !== "number" ||
    typeof v.updated_at !== "string"
  ) {
    return null;
  }
  return v as unknown as Item;
}

function nullableId(v: unknown): v is number | null {
  return v === null || typeof v === "number";
}

// An idea attached to both an item and a day is malformed (the server never sends it).
function toIdea(v: unknown): Idea | null {
  if (
    !isRecord(v) ||
    typeof v.id !== "number" ||
    !IDEA_TYPES.some((t) => t === v.type) ||
    !nullableId(v.custom_type_id) ||
    typeof v.title !== "string" ||
    typeof v.note !== "string" ||
    !nullableId(v.item_id) ||
    !nullableDate(v.day) ||
    (v.item_id !== null && v.day !== null) ||
    !nullableString(v.author_email) ||
    !nullableString(v.author_name) ||
    typeof v.can_edit !== "boolean" ||
    typeof v.version !== "number" ||
    typeof v.updated_at !== "string"
  ) {
    return null;
  }
  return {
    id: v.id,
    type: v.type as IdeaType,
    custom_type_id: v.custom_type_id,
    title: v.title,
    note: v.note,
    item_id: v.item_id,
    day: v.day,
    author_email: v.author_email,
    author_name: v.author_name,
    can_edit: v.can_edit,
    version: v.version,
    updated_at: v.updated_at,
  };
}

function toCustomType(v: unknown): CustomType | null {
  if (
    !isRecord(v) ||
    typeof v.id !== "number" ||
    typeof v.name !== "string" ||
    typeof v.icon !== "string" ||
    typeof v.tint !== "number" ||
    !Number.isInteger(v.tint) ||
    v.tint < 0 ||
    v.tint > 5 ||
    typeof v.version !== "number" ||
    typeof v.updated_at !== "string"
  ) {
    return null;
  }
  return { id: v.id, name: v.name, icon: v.icon, tint: v.tint, version: v.version, updated_at: v.updated_at };
}

function toChoice(v: unknown): Choice | null {
  if (
    !isRecord(v) ||
    typeof v.id !== "number" ||
    typeof v.version !== "number" ||
    !Array.isArray(v.item_ids) ||
    !v.item_ids.every((n) => typeof n === "number")
  ) {
    return null;
  }
  return { id: v.id, version: v.version, item_ids: v.item_ids as number[] };
}

function toMark(v: unknown): Mark | null {
  if (
    !isRecord(v) ||
    (v.kind !== "option" && v.kind !== "idea") ||
    typeof v.id !== "number" ||
    typeof v.name !== "string" ||
    typeof v.mine !== "boolean"
  ) {
    return null;
  }
  return { kind: v.kind, id: v.id, name: v.name, mine: v.mine };
}

function toMarkResult(v: unknown): MarkResult | null {
  if (!isRecord(v) || (v.kind !== "option" && v.kind !== "idea") || typeof v.id !== "number" || !Array.isArray(v.marks)) {
    return null;
  }
  const marks: MarkResult["marks"] = [];
  for (const m of v.marks) {
    if (!isRecord(m) || typeof m.name !== "string" || typeof m.mine !== "boolean") {
      return null;
    }
    marks.push({ name: m.name, mine: m.mine });
  }
  return { kind: v.kind, id: v.id, marks };
}

function toTodoPerson(v: unknown): TodoPerson | null {
  return isRecord(v) && typeof v.name === "string" && typeof v.mine === "boolean" ? { name: v.name, mine: v.mine } : null;
}

function toTodoAssignee(v: unknown): TodoAssignee | null {
  const p = toTodoPerson(v);
  return p === null || !isRecord(v) || typeof v.email !== "string" || v.email === "" ? null : { email: v.email, ...p };
}

function nullableDoneBy(v: unknown): TodoPerson | null | undefined {
  return v === null ? null : (toTodoPerson(v) ?? undefined);
}

function toTodo(v: unknown): Todo | null {
  if (
    !isRecord(v) ||
    typeof v.id !== "number" ||
    typeof v.version !== "number" ||
    typeof v.title !== "string" ||
    typeof v.start_date !== "string" ||
    parseISO(v.start_date) === null ||
    !nullableDate(v.due_date) ||
    !CADENCES.some((c) => c === v.cadence) ||
    !nullableId(v.item_id) ||
    typeof v.end_date !== "string" ||
    parseISO(v.end_date) === null ||
    !Array.isArray(v.assignees) ||
    typeof v.done !== "boolean" ||
    !nullableString(v.done_at)
  ) {
    return null;
  }
  const assignees = mapAll(v.assignees, toTodoAssignee);
  const doneBy = nullableDoneBy(v.done_by);
  if (assignees === null || doneBy === undefined) {
    return null;
  }
  return {
    id: v.id,
    version: v.version,
    title: v.title,
    start_date: v.start_date,
    due_date: v.due_date,
    cadence: v.cadence as Cadence,
    item_id: v.item_id,
    end_date: v.end_date,
    assignees,
    done: v.done,
    done_by: doneBy,
    done_at: v.done_at,
  };
}

function toTickState(v: unknown): TickState | null {
  if (!isRecord(v) || typeof v.done !== "boolean" || !nullableString(v.done_at)) {
    return null;
  }
  const doneBy = nullableDoneBy(v.done_by);
  return doneBy === undefined ? null : { done: v.done, done_by: doneBy, done_at: v.done_at };
}

function toTickAnswer(v: unknown): TickAnswer | null {
  if (!isRecord(v) || typeof v.todo_id !== "number" || typeof v.applied !== "boolean") {
    return null;
  }
  const now = toTickState(v);
  const previous = toTickState(v.previous);
  return now === null || previous === null ? null : { ...now, todo_id: v.todo_id, previous, applied: v.applied };
}

function mapAll<T>(raw: unknown, conv: (v: unknown) => T | null): T[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const out: T[] = [];
  for (const r of raw) {
    const x = conv(r);
    if (x === null) {
      return null;
    }
    out.push(x);
  }
  return out;
}

// Unknown extra top-level keys are ignored (later sections).
export const validateTripView: Validate<TripView> = (b) => {
  if (!isRecord(b)) {
    return null;
  }
  const trip = toTrip(b.trip);
  const items = mapAll(b.items, toItem);
  const types = mapAll(b.types, toCustomType);
  // An absent list is an empty one (an older server); a present one must be valid.
  const members = b.members === undefined ? [] : mapAll(b.members, toMember);
  const ideas = b.ideas === undefined ? [] : mapAll(b.ideas, toIdea);
  const choices = b.choices === undefined ? [] : mapAll(b.choices, toChoice);
  const marks = b.marks === undefined ? [] : mapAll(b.marks, toMark);
  const todos = b.todos === undefined ? [] : mapAll(b.todos, toTodo);
  return trip === null ||
    items === null ||
    types === null ||
    members === null ||
    ideas === null ||
    choices === null ||
    marks === null ||
    todos === null
    ? null
    : { trip, items, types, members, ideas, choices, marks, todos };
};

function toMember(v: unknown): TripMember | null {
  if (!isRecord(v) || typeof v.email !== "string" || v.email === "" || typeof v.name !== "string" || v.name === "") {
    return null;
  }
  return { email: v.email, name: v.name, role: roleOf(v.role) };
}

// The members write answer: the full people list, owner first.
export const validateMemberList: Validate<TripMember[]> = (b) => (isRecord(b) ? mapAll(b.members, toMember) : null);

// Bare {color_scheme, display_name, send_hour, time_zone}, not wrapped. An unknown scheme, or a missing or bad hour or
// zone, is a failure here (the server rejects bad input with invalid_setting and always sends both).
export const validateSettings: Validate<Settings> = (b) => {
  if (!isRecord(b)) {
    return null;
  }
  const scheme = COLOR_SCHEMES.find((c) => c === b.color_scheme);
  if (scheme === undefined || !validHour(b.send_hour) || !validZoneName(b.time_zone)) {
    return null;
  }
  return { color_scheme: scheme, display_name: displayNameOf(b.display_name), send_hour: b.send_hour, time_zone: b.time_zone };
};

// Routes that answer 204 with no body validate with this; it is the only validator a bodyless 204 satisfies.
export const NO_BODY: Validate<true> = () => true;

export type NtfyResult = { setup_url: string; password: string | null; phone: Phone | null };
export const validateNtfy: Validate<NtfyResult> = (b) => {
  if (!isRecord(b) || typeof b.setup_url !== "string" || (b.password != null && (typeof b.password !== "string" || b.password === ""))) {
    return null;
  }
  return { setup_url: b.setup_url, password: (b.password as string | null | undefined) ?? null, phone: phoneOf(b) };
};

export type NtfyReset = { password: string; setup_url: string; phone: Phone | null };
export const validateNtfyReset: Validate<NtfyReset> = (b) =>
  isRecord(b) && typeof b.password === "string" && b.password !== "" && typeof b.setup_url === "string"
    ? { password: b.password, setup_url: b.setup_url, phone: phoneOf(b) }
    : null;

export const validatePhoneOnly: Validate<{ phone: Phone | null }> = (b) => (isRecord(b) ? { phone: phoneOf(b) } : null);

export const validateDestinations: Validate<Destination[]> = (b) =>
  isRecord(b) && Array.isArray(b.destinations) && b.destinations.every(isDestination)
    ? (b.destinations as Destination[])
    : null;

export type DestinationCreated = { destination: Destination; signing_secret: string | null; phone: Phone | null };
export const validateDestinationCreated: Validate<DestinationCreated> = (b) => {
  if (!isRecord(b) || !isDestination(b.destination) || (b.signing_secret != null && (typeof b.signing_secret !== "string" || b.signing_secret === ""))) {
    return null;
  }
  return {
    destination: b.destination,
    signing_secret: (b.signing_secret as string | null | undefined) ?? null,
    phone: phoneOf(b),
  };
};

// gone: true means the server deleted the row because the destination no longer exists in notifications. The key is
// absent otherwise.
export type DestinationChecked = { destination: Destination; phone: Phone | null; gone?: boolean };
export const validateDestinationChecked: Validate<DestinationChecked> = (b) => {
  if (!isRecord(b) || !isDestination(b.destination) || ("gone" in b && typeof b.gone !== "boolean")) {
    return null;
  }
  const out = { destination: b.destination, phone: phoneOf(b) };
  return b.gone === true ? { ...out, gone: true } : out;
};

export const validateMembers: Validate<string[]> = (b) =>
  isRecord(b) && Array.isArray(b.members) && b.members.every((m) => typeof m === "string")
    ? (b.members as string[])
    : null;

function isJSON(res: Response): boolean {
  return (res.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/json");
}

// The aggregate read's Content-Type: application/json plus a trips=trip-view parameter (case, spacing and extra
// parameters tolerated, like isJSON). Success-only: error bodies keep plain application/json.
function isTripView(res: Response): boolean {
  const parts = (res.headers.get("Content-Type") ?? "").split(";").map((p) => p.trim().toLowerCase());
  return parts[0] === "application/json" && parts.slice(1).some((p) => p.replace(/\s*=\s*/, "=") === "trips=trip-view");
}

function toItemRef(v: unknown): ItemRef | null {
  if (!isRecord(v) || typeof v.id !== "number" || typeof v.title !== "string" || typeof v.start_date !== "string") {
    return null;
  }
  if (v.end_date != null && typeof v.end_date !== "string") {
    return null;
  }
  return { id: v.id, title: v.title, start_date: v.start_date, end_date: (v.end_date as string | null | undefined) ?? null };
}

// A body without a valid items array, or with a bad entry, gives an empty list.
function namedItems(body: unknown): ItemRef[] {
  const raw = isRecord(body) && Array.isArray(body.items) ? body.items : [];
  const items: ItemRef[] = [];
  for (const r of raw) {
    const ref = toItemRef(r);
    if (ref === null) {
      return [];
    }
    items.push(ref);
  }
  return items;
}

function toIdeaRef(v: unknown): IdeaRef | null {
  if (!isRecord(v) || typeof v.id !== "number" || typeof v.title !== "string" || !nullableDate(v.day === undefined ? null : v.day)) {
    return null;
  }
  return { id: v.id, title: v.title, day: (v.day as string | null | undefined) ?? null };
}

// Parsed apart from the items: a body without a valid ideas array, or with a bad entry, gives an empty idea list and
// never touches the item list.
function namedIdeas(body: unknown): IdeaRef[] {
  const raw = isRecord(body) && Array.isArray(body.ideas) ? body.ideas : [];
  const ideas: IdeaRef[] = [];
  for (const r of raw) {
    const ref = toIdeaRef(r);
    if (ref === null) {
      return [];
    }
    ideas.push(ref);
  }
  return ideas;
}

// The ids a choice-route refusal names; a missing or malformed list is empty.
function namedIds(body: unknown): number[] {
  const raw = isRecord(body) && Array.isArray(body.ids) ? body.ids : [];
  return raw.every((n) => typeof n === "number") ? (raw as number[]) : [];
}

// The emails a not_member refusal names; a missing or malformed list is empty.
function namedEmails(body: unknown): string[] {
  const raw = isRecord(body) && Array.isArray(body.emails) ? body.emails : [];
  return raw.every((e) => typeof e === "string") ? (raw as string[]) : [];
}

// The choice an item edit's item_in_choice names; missing or malformed is null, and a bad titles list is empty.
function namedChoice(body: unknown): ChoiceRef | null {
  const c = isRecord(body) ? body.choice : undefined;
  if (!isRecord(c) || typeof c.id !== "number") {
    return null;
  }
  const titles = Array.isArray(c.titles) && c.titles.every((t) => typeof t === "string") ? (c.titles as string[]) : [];
  return { id: c.id, titles };
}

// The newer record of a version_conflict, or null when it is missing, invalid, or the route supplies no validator.
function conflictCurrent(body: unknown, conflict?: Validate<Current>): Current | null {
  if (conflict === undefined || !isRecord(body)) {
    return null;
  }
  return conflict(body.current);
}

async function request<T>(
  path: string,
  init: RequestInit,
  validate: Validate<T>,
  okCheck?: (res: Response) => boolean,
  conflict?: Validate<Current>,
): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(path, { ...init, credentials: "same-origin", redirect: "manual" });
  } catch {
    return UNAVAILABLE; // network TypeError (or anything else fetch throws)
  }

  // 1. The edge's down page replaces 502-504 whatever the body.
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    return UNAVAILABLE;
  }

  // 1b. A bodyless 204 only satisfies a validator that accepts no body (NO_BODY); any other route fails closed.
  if (res.status === 204) {
    const data = validate(undefined);
    return data === null ? GENERIC : { kind: "ok", data };
  }

  // 2. Non-JSON body.
  if (!isJSON(res)) {
    if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403 || res.status === 200) {
      return { kind: "session_expired" };
    }
    return res.status >= 500 ? UNAVAILABLE : GENERIC;
  }

  // 6. A JSON Content-Type whose body does not parse maps by status.
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return res.status >= 500 ? UNAVAILABLE : GENERIC;
  }

  const code = isRecord(body) && typeof body.error === "string" ? body.error : "";

  // 3. JSON 401 unauthenticated.
  if (res.status === 401 && code === "unauthenticated") {
    return { kind: "unauthenticated" };
  }

  // 4. OK payload, field error, queue full.
  if (res.ok) {
    if (okCheck !== undefined && !okCheck(res)) {
      return GENERIC;
    }
    const data = validate(body);
    return data === null ? (res.status >= 500 ? UNAVAILABLE : GENERIC) : { kind: "ok", data };
  }
  if (code === "invalid_text") {
    return { kind: "invalid_text" };
  }
  if (code === "dates_strand_items") {
    return { kind: "dates_strand_items", items: namedItems(body), ideas: namedIdeas(body) };
  }
  if (code === "type_in_use") {
    return { kind: "type_in_use", items: namedItems(body), ideas: namedIdeas(body) };
  }
  if (code === "item_gone") {
    return { kind: "item_gone" };
  }
  if (code === "not_member") {
    return { kind: "not_member", emails: namedEmails(body) };
  }
  if (code === "item_in_choice") {
    return { kind: "item_in_choice", choice: namedChoice(body), ids: namedIds(body) };
  }
  if (code === "option_gone" || code === "option_type") {
    return { kind: code, ids: namedIds(body) };
  }
  if (code === "version_conflict") {
    return { kind: "version_conflict", current: conflictCurrent(body, conflict) };
  }
  if (code === "role_denied") {
    return { kind: "role_denied" };
  }
  const member = MEMBER_CODES.find((c) => c === code);
  if (member !== undefined) {
    return { kind: member };
  }
  const notify = NOTIFY_CODES.find((c) => c === code);
  if (notify !== undefined) {
    return { kind: notify };
  }
  const trip = TRIP_CODES.find((c) => c === code);
  if (trip !== undefined) {
    return { kind: trip };
  }

  // 5. Every other JSON error. The code is never shown.
  return GENERIC;
}

const JSON_HEADERS = { "Content-Type": "application/json" };

export function getMe(): Promise<ApiResult<Me>> {
  return request("/api/me", { method: "GET" }, validateMe);
}

export function searchMembers(q: string): Promise<ApiResult<string[]>> {
  return request("/api/members?q=" + encodeURIComponent(q), { method: "GET" }, validateMembers);
}

// Every write route (POST, PUT, PATCH and DELETE) goes through the server's stateChanging wrapper, which answers 415
// unless the request is JSON, so each write sends a JSON Content-Type and a body.
function write<T>(
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body: unknown,
  validate: Validate<T>,
  conflict?: Validate<Current>,
): Promise<ApiResult<T>> {
  return request(path, { method, headers: JSON_HEADERS, body: JSON.stringify(body) }, validate, undefined, conflict);
}

export function postNtfy(): Promise<ApiResult<NtfyResult>> {
  return write("POST", "/api/notify/ntfy", {}, validateNtfy);
}

export function postNtfyReset(): Promise<ApiResult<NtfyReset>> {
  return write("POST", "/api/notify/ntfy/reset", {}, validateNtfyReset);
}

export function postNtfyTest(): Promise<ApiResult<{ phone: Phone | null }>> {
  return write("POST", "/api/notify/ntfy/test", {}, validatePhoneOnly);
}

export function getDestinations(): Promise<ApiResult<Destination[]>> {
  return request("/api/notify/destinations", { method: "GET" }, validateDestinations);
}

export function postDestination(d: {
  kind: "discord" | "webhook";
  label: string;
  url: string;
}): Promise<ApiResult<DestinationCreated>> {
  return write("POST", "/api/notify/destinations", d, validateDestinationCreated);
}

export function checkDestination(id: number): Promise<ApiResult<DestinationChecked>> {
  return write("POST", `/api/notify/destinations/${id}/check`, {}, validateDestinationChecked);
}

export function postDestinationTest(id: number): Promise<ApiResult<{ phone: Phone | null }>> {
  return write("POST", `/api/notify/destinations/${id}/test`, {}, validatePhoneOnly);
}

export function listTrips(): Promise<ApiResult<Trip[]>> {
  return request("/api/trips", { method: "GET" }, validateTripList);
}

export function getTrip(id: number): Promise<ApiResult<TripView>> {
  return request(`/api/trips/${id}/view`, { method: "GET" }, validateTripView, isTripView);
}

export function createTrip(input: TripInput): Promise<ApiResult<Trip>> {
  return write("POST", "/api/trips", input, validateTripBody);
}

export function updateTrip(id: number, input: TripInput, version: number): Promise<ApiResult<Trip>> {
  return write("PUT", `/api/trips/${id}`, { ...input, version }, validateTripBody, toTrip);
}

export function deleteTrip(id: number, version: number): Promise<ApiResult<true>> {
  return write("DELETE", `/api/trips/${id}`, { version }, NO_BODY, toTrip);
}

export function addMember(tripId: number, input: { email: string; role: TripRole }): Promise<ApiResult<TripMember[]>> {
  return write("POST", `/api/trips/${tripId}/members`, input, validateMemberList);
}

export function setMemberRole(tripId: number, input: { email: string; role: TripRole }): Promise<ApiResult<TripMember[]>> {
  return write("PUT", `/api/trips/${tripId}/members`, input, validateMemberList);
}

export function removeMember(tripId: number, email: string): Promise<ApiResult<TripMember[]>> {
  return write("DELETE", `/api/trips/${tripId}/members`, { email }, validateMemberList);
}

const validateItemBody: Validate<Item> = (b) => (isRecord(b) ? toItem(b.item) : null);
const validateTypeBody: Validate<CustomType> = (b) => (isRecord(b) ? toCustomType(b.type) : null);

export function createItem(tripId: number, input: ItemInput): Promise<ApiResult<Item>> {
  return write("POST", `/api/trips/${tripId}/items`, input, validateItemBody);
}

export function updateItem(tripId: number, itemId: number, input: ItemInput, version: number): Promise<ApiResult<Item>> {
  return write("PUT", `/api/trips/${tripId}/items/${itemId}`, { ...input, version }, validateItemBody, toItem);
}

export function deleteItem(tripId: number, itemId: number, version: number): Promise<ApiResult<true>> {
  return write("DELETE", `/api/trips/${tripId}/items/${itemId}`, { version }, NO_BODY, toItem);
}

const validateIdeaBody: Validate<Idea> = (b) => (isRecord(b) ? toIdea(b.idea) : null);

export function createIdea(tripId: number, input: IdeaInput): Promise<ApiResult<Idea>> {
  return write("POST", `/api/trips/${tripId}/ideas`, input, validateIdeaBody);
}

export function updateIdea(tripId: number, ideaId: number, input: IdeaInput, version: number): Promise<ApiResult<Idea>> {
  return write("PUT", `/api/trips/${tripId}/ideas/${ideaId}`, { ...input, version }, validateIdeaBody, toIdea);
}

export function deleteIdea(tripId: number, ideaId: number, version: number): Promise<ApiResult<true>> {
  return write("DELETE", `/api/trips/${tripId}/ideas/${ideaId}`, { version }, NO_BODY, toIdea);
}

// The add-to-plan answer: the new item and how many current members' marks the idea's conversion removed.
export type AddedPlan = { item: Item; cleared_marks: number };

const validateAddedPlan: Validate<AddedPlan> = (b) => {
  const item = validateItemBody(b);
  if (item === null || !isRecord(b)) {
    return null;
  }
  const n = b.cleared_marks;
  return { item, cleared_marks: typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0 };
};

// Turns an idea into a plan; the answer is the new item. A conflict's `current` is the idea.
export function addToPlan(tripId: number, ideaId: number, version: number, input: AddToPlanInput): Promise<ApiResult<AddedPlan>> {
  return write("POST", `/api/trips/${tripId}/ideas/${ideaId}/add-to-plan`, { version, ...input }, validateAddedPlan, toIdea);
}

// Undo of an add-to-plan: the plan is deleted and the idea comes back.
export function undoAddToPlan(tripId: number, itemId: number): Promise<ApiResult<Idea>> {
  return write("POST", `/api/trips/${tripId}/items/${itemId}/undo-add-to-plan`, {}, validateIdeaBody);
}

const validateChoiceBody: Validate<Choice> = (b) => (isRecord(b) ? toChoice(b.choice) : null);

export function createChoice(tripId: number, itemIds: number[]): Promise<ApiResult<Choice>> {
  return write("POST", `/api/trips/${tripId}/choices`, { item_ids: itemIds }, validateChoiceBody);
}

// The full new option set; a conflict's `current` is the choice.
export function updateChoice(tripId: number, choiceId: number, itemIds: number[], version: number): Promise<ApiResult<Choice>> {
  return write("PUT", `/api/trips/${tripId}/choices/${choiceId}`, { version, item_ids: itemIds }, validateChoiceBody, toChoice);
}

export function deleteChoice(tripId: number, choiceId: number, version: number): Promise<ApiResult<true>> {
  return write("DELETE", `/api/trips/${tripId}/choices/${choiceId}`, { version }, NO_BODY, toChoice);
}

// "I'm in" on an option (an item in a choice) or an idea; idempotent.
export function setMark(tripId: number, kind: MarkKind, id: number, isIn: boolean): Promise<ApiResult<MarkResult>> {
  return write("PUT", `/api/trips/${tripId}/marks`, { kind, id, in: isIn }, toMarkResult);
}

const validateTodoBody: Validate<Todo> = (b) => (isRecord(b) ? toTodo(b.todo) : null);

export function createTodo(tripId: number, input: TodoInput): Promise<ApiResult<Todo>> {
  return write("POST", `/api/trips/${tripId}/todos`, input, validateTodoBody);
}

// Assignees are a full replacement; a conflict's `current` is the to-do.
export function updateTodo(tripId: number, todoId: number, input: TodoInput, version: number): Promise<ApiResult<Todo>> {
  return write("PUT", `/api/trips/${tripId}/todos/${todoId}`, { ...input, version }, validateTodoBody, toTodo);
}

export function deleteTodo(tripId: number, todoId: number, version: number): Promise<ApiResult<true>> {
  return write("DELETE", `/api/trips/${tripId}/todos/${todoId}`, { version }, NO_BODY, toTodo);
}

// A tick sends the wanted state with a client operation id, so a replay is safe; the answer is bare (not wrapped).
export function setTodoDone(tripId: number, todoId: number, done: boolean, opId: string): Promise<ApiResult<TickAnswer>> {
  return write("PUT", `/api/trips/${tripId}/todos/${todoId}/done`, { done, op_id: opId }, toTickAnswer);
}

export function createType(tripId: number, input: TypeInput): Promise<ApiResult<CustomType>> {
  return write("POST", `/api/trips/${tripId}/types`, input, validateTypeBody);
}

export function updateType(tripId: number, typeId: number, input: TypeInput, version: number): Promise<ApiResult<CustomType>> {
  return write("PUT", `/api/trips/${tripId}/types/${typeId}`, { ...input, version }, validateTypeBody, toCustomType);
}

export function deleteType(tripId: number, typeId: number, version: number): Promise<ApiResult<true>> {
  return write("DELETE", `/api/trips/${tripId}/types/${typeId}`, { version }, NO_BODY, toCustomType);
}

export function saveSettings(s: Partial<Settings>): Promise<ApiResult<Settings>> {
  return write("PATCH", "/api/settings", s, validateSettings);
}

export type TripField = "name" | "start" | "end" | "zone";

function dateOk(v: string): boolean {
  const p = parseISO(v);
  return p !== null && p.y >= 1900 && p.y <= 2200;
}

// Which dialog field a trip failure belongs to, or null when it is not a field error. invalid_date lands on the
// first date input whose submitted value is empty, malformed or out of range (start first), else on End date.
export function tripFieldFor(kind: Failure["kind"], input: Pick<TripInput, "start_date" | "end_date">): TripField | null {
  switch (kind) {
    case "invalid_name":
      return "name";
    case "invalid_zone":
      return "zone";
    case "invalid_dates":
      return "end";
    case "invalid_date":
      return !dateOk(input.start_date) ? "start" : "end";
    default:
      return null;
  }
}

export function deleteDestination(id: number): Promise<ApiResult<{ phone: Phone | null }>> {
  return write("DELETE", `/api/notify/destinations/${id}`, {}, validatePhoneOnly);
}
