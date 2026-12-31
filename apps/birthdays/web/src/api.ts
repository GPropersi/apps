// Typed API client. Every response lands on exactly one ApiResult. The edge (Traefik errors middleware, Cloudflare
// Access) can answer with HTML for 502-504, 5xx and expired sessions, so the Content-Type is checked before any body
// is read, and nothing here ever rejects.

export const START_TABS = ["auto", "add", "view"] as const;
export const LIST_VIEWS = ["upcoming", "month", "name", "calendar"] as const;
export const CALENDAR_ZOOMS = ["year", "month", "week"] as const;
export const COLOR_SCHEMES = ["confetti", "frosting", "candle"] as const;

export type StartTab = (typeof START_TABS)[number];
export type ListView = (typeof LIST_VIEWS)[number];
export type CalendarZoom = (typeof CALENDAR_ZOOMS)[number];
export type ColorScheme = (typeof COLOR_SCHEMES)[number];

// Preference fields: the only ones PATCH /api/settings accepts.
export type Prefs = {
  auto_remind: boolean;
  default_offsets: number[];
  start_tab: StartTab;
  list_view: ListView;
  calendar_zoom: CalendarZoom;
  color_scheme: ColorScheme;
  send_hour: number;
  time_zone: string;
  default_ntfy: DefaultNtfy;
};

// Whether the default route also sends to the main ntfy topic.
export type DefaultNtfy = "main" | "off";
const DEFAULT_NTFY_VALUES: readonly DefaultNtfy[] = ["main", "off"];

export const DEFAULT_SEND_HOUR = 7;
export const DEFAULT_TIME_ZONE = "America/Los_Angeles";

// Server-derived counters; only a response may change them (HTTP API merge rule).
export type Counters = { ntfy: boolean; destinations: number; stale_destinations: number };

export type Settings = Prefs & Counters;

export const BIRTHDAY_KIND_ID = 1;
export const ANNIVERSARY_KIND_ID = 2;
export const OTHER_KINDS_ID = 3;
// Up to this many kinds show as an inline row of pills (list filter, Add picker); more collapse into a disclosure or select.
export const KIND_PILL_MAX = 6;

export const KIND_SOURCES = ["owner", "refiled", "default"] as const;
export type KindSource = (typeof KIND_SOURCES)[number];

export type Kind = {
  id: number;
  name: string;
  built_in: boolean;
  tint: number;
  gift_ideas: boolean;
  notes: boolean;
};
export type KindWithCount = Kind & { date_count: number };
// The App-owned kinds state: `status` is "loading" only before the first list arrives; a refetch keeps the old list.
export type KindsInfo = { kinds: KindWithCount[]; status: "loading" | "ok" | "failed"; refetch: () => Promise<void> };

export type Birthday = {
  id: number;
  name: string;
  month: number;
  day: number;
  year: number | null;
  yearly: boolean;
  is_mine: boolean;
  owner_email: string;
  reminder_offsets: number[];
  kind: Kind;
  owner_kind_name: string;
  kind_source: KindSource;
  // The viewer's own send hour for this date (0..23), or null when it follows Settings.
  send_hour: number | null;
};

export type Gift = { id: number; text: string; shared: boolean; author_email: string; mine: boolean };
export type Destination = {
  id: number;
  kind: "discord" | "webhook" | "webpush";
  label: string;
  hint: string;
  stale: boolean;
  // Only on a webpush row: the 32-hex endpoint fingerprint and whether the device expired (equals `stale`).
  fingerprint?: string;
  expired?: boolean;
};
export type Note = { text: string; shared: boolean; author_email: string; mine: boolean; updated_at: string };
// `notes` is undefined when the Notes section is off for the date's kind (the server omits the key), [] when on but empty.
export type LinkedMember = { email: string; i_cut: boolean; sharing: boolean };
export type BirthdayDetail = {
  birthday: Birthday;
  shares: string[] | null;
  gifts: Gift[];
  notes?: Note[];
  linked_with: LinkedMember[];
};

// Error codes the server returns in `{"error": code}`; each becomes a Failure of that kind.
const SERVER_CODES = [
  "invalid_name",
  "invalid_date",
  "invalid_year",
  "invalid_offsets",
  "invalid_setting",
  "invalid_email",
  "invalid_text",
  "invalid_shared",
  "invalid_url",
  "invalid_label",
  "url_not_public",
  "self_share",
  "empty",
  "not_owner",
  "not_found",
  "too_many_birthdays",
  "too_many_shares",
  "too_many_gifts",
  "too_many_destinations",
  "ntfy_not_set_up",
  "rate_limited",
  "notify_unavailable",
  "destination_stale",
  "duplicate_kind",
  "too_many_kinds",
  "kind_not_found",
  "builtin_kind_immutable",
  "invalid_kind_target",
  "too_many_ids",
  "invalid_rule",
  "destination_not_found",
  "invalid_zone",
  "invalid_hour",
  "invalid_subscription",
  "invalid_endpoint",
  "not_webpush",
  "webpush_disabled",
  "webpush_limit",
  "webpush_unavailable",
  "destination_changed",
  "batch_not_found",
  "gone",
  "invalid_destination",
  "date_passed",
  "self_send",
  "not_owned",
  "unknown_recipient",
  "too_many_pending_pair",
  "too_many_pending",
] as const;
export type ServerCode = (typeof SERVER_CODES)[number];

export type Failure =
  | { kind: "unavailable" }
  | { kind: "session_expired" }
  | { kind: "unauthenticated" }
  | { kind: "generic" }
  // `room` (a 409 on accept: how many more dates fit) and `retryAfter` (seconds, from Retry-After) are set only when valid.
  | { kind: ServerCode; room?: number; retryAfter?: number };

export type ApiResult<T> = { kind: "ok"; data: T } | Failure;

// App's session-failure handler: true when the failure ended the session (callers stop), false otherwise.
export type SessionFail = (f: Failure | { kind: "ok" }) => boolean;

type Validate<T> = (body: unknown) => T | null;

const UNAVAILABLE: Failure = { kind: "unavailable" };
const GENERIC: Failure = { kind: "generic" };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isIntArray(v: unknown): v is number[] {
  return Array.isArray(v) && v.every((n) => typeof n === "number" && Number.isInteger(n));
}

function oneOf<T extends string>(list: readonly T[], v: unknown, fallback: T): T {
  return typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : fallback;
}

// An unknown enum value from the server is softened to the default (so an unknown colour scheme renders Confetti)
// rather than failing the whole load.
export function toSettings(v: unknown): Settings | null {
  if (
    !isRecord(v) ||
    typeof v.auto_remind !== "boolean" ||
    !isIntArray(v.default_offsets) ||
    typeof v.ntfy !== "boolean" ||
    typeof v.destinations !== "number" ||
    typeof v.stale_destinations !== "number"
  ) {
    return null;
  }
  return {
    auto_remind: v.auto_remind,
    default_offsets: v.default_offsets,
    start_tab: oneOf(START_TABS, v.start_tab, "auto"),
    list_view: oneOf(LIST_VIEWS, v.list_view, "upcoming"),
    calendar_zoom: oneOf(CALENDAR_ZOOMS, v.calendar_zoom, "month"),
    color_scheme: oneOf(COLOR_SCHEMES, v.color_scheme, "confetti"),
    send_hour:
      typeof v.send_hour === "number" && Number.isInteger(v.send_hour) && v.send_hour >= 0 && v.send_hour <= 23
        ? v.send_hour
        : DEFAULT_SEND_HOUR,
    time_zone: typeof v.time_zone === "string" && v.time_zone.trim() !== "" ? v.time_zone : DEFAULT_TIME_ZONE,
    default_ntfy: oneOf(DEFAULT_NTFY_VALUES, v.default_ntfy, "main"),
    ntfy: v.ntfy,
    destinations: v.destinations,
    stale_destinations: v.stale_destinations,
  };
}

function isKind(v: unknown): v is Kind {
  return (
    isRecord(v) &&
    typeof v.id === "number" &&
    typeof v.name === "string" &&
    typeof v.built_in === "boolean" &&
    typeof v.tint === "number" &&
    Number.isInteger(v.tint) &&
    v.tint >= 0 &&
    v.tint <= 5 &&
    typeof v.gift_ideas === "boolean" &&
    typeof v.notes === "boolean"
  );
}

function toKind(v: unknown): Kind | null {
  return isKind(v)
    ? { id: v.id, name: v.name, built_in: v.built_in, tint: v.tint, gift_ideas: v.gift_ideas, notes: v.notes }
    : null;
}

// Validates one date and returns a copy with kind_source normalised (an unknown value becomes "default" so the list
// still loads). A missing yearly or kind is malformed, and a one-off (yearly false) always has a year.
function toBirthday(v: unknown): Birthday | null {
  if (
    !isRecord(v) ||
    typeof v.id !== "number" ||
    typeof v.name !== "string" ||
    typeof v.month !== "number" ||
    typeof v.day !== "number" ||
    !(v.year === null || typeof v.year === "number") ||
    typeof v.yearly !== "boolean" ||
    typeof v.is_mine !== "boolean" ||
    typeof v.owner_email !== "string" ||
    !isIntArray(v.reminder_offsets) ||
    typeof v.owner_kind_name !== "string" ||
    !(v.send_hour === null || isHour(v.send_hour))
  ) {
    return null;
  }
  const kind = toKind(v.kind);
  if (kind === null || (!v.yearly && v.year === null)) {
    return null;
  }
  return {
    id: v.id,
    name: v.name,
    month: v.month,
    day: v.day,
    year: v.year,
    yearly: v.yearly,
    is_mine: v.is_mine,
    owner_email: v.owner_email,
    reminder_offsets: v.reminder_offsets,
    kind,
    owner_kind_name: v.owner_kind_name,
    kind_source: oneOf(KIND_SOURCES, v.kind_source, "default"),
    send_hour: v.send_hour,
  };
}

function isHour(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 23;
}

const validateSendHour: Validate<{ send_hour: number }> = (b) =>
  isRecord(b) && isHour(b.send_hour) ? { send_hour: b.send_hour } : null;

function isGift(v: unknown): v is Gift {
  return (
    isRecord(v) &&
    typeof v.id === "number" &&
    typeof v.text === "string" &&
    typeof v.shared === "boolean" &&
    typeof v.author_email === "string" &&
    typeof v.mine === "boolean"
  );
}

function isNote(v: unknown): v is Note {
  return (
    isRecord(v) &&
    typeof v.text === "string" &&
    typeof v.shared === "boolean" &&
    typeof v.author_email === "string" &&
    typeof v.mine === "boolean" &&
    typeof v.updated_at === "string"
  );
}

function isDestination(v: unknown): v is Destination {
  return (
    isRecord(v) &&
    typeof v.id === "number" &&
    (v.kind === "discord" ||
      v.kind === "webhook" ||
      (v.kind === "webpush" &&
        typeof v.fingerprint === "string" &&
        v.fingerprint.length === 32 &&
        typeof v.expired === "boolean")) &&
    typeof v.label === "string" &&
    typeof v.hint === "string" &&
    typeof v.stale === "boolean"
  );
}

export type CutoverKind = "owner" | "recipient" | "both";
export type Me = { email: string; settings: Settings; cutover_notice: CutoverKind | null; cutover_dropped: boolean };

// Fail closed: a missing or unknown notice kind shows nothing and never fails the sign-in.
function toCutoverKind(v: unknown): CutoverKind | null {
  return v === "owner" || v === "recipient" || v === "both" ? v : null;
}

export const validateMe: Validate<Me> = (b) => {
  if (!isRecord(b) || typeof b.email !== "string" || b.email === "") {
    return null;
  }
  const settings = toSettings(b.settings);
  if (settings === null) {
    return null;
  }
  return {
    email: b.email,
    settings,
    cutover_notice: toCutoverKind(b.cutover_notice),
    cutover_dropped: b.cutover_dropped === true,
  };
};

export type NtfyMode = "off" | "main" | "own";
export type Rule = { ntfy: NtfyMode; destination_ids: number[] };
export type KindRule = Rule & { kind_id: number };
export type DateRule = Rule & { birthday_id: number };
export type Routing = { kind_rules: KindRule[]; date_rules: DateRule[]; setup_url: string | null };

const NTFY_MODES: readonly string[] = ["off", "main", "own"];

function isPosInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

function toRule(v: unknown, idKey: "kind_id" | "birthday_id"): { id: number; rule: Rule } | null {
  if (
    !isRecord(v) ||
    !isPosInt(v[idKey]) ||
    typeof v.ntfy !== "string" ||
    !NTFY_MODES.includes(v.ntfy) ||
    !Array.isArray(v.destination_ids) ||
    !v.destination_ids.every(isPosInt)
  ) {
    return null;
  }
  return { id: v[idKey], rule: { ntfy: v.ntfy as NtfyMode, destination_ids: [...v.destination_ids] } };
}

export const validateRouting: Validate<Routing> = (b) => {
  if (!isRecord(b) || !Array.isArray(b.kind_rules) || !Array.isArray(b.date_rules)) {
    return null;
  }
  if (b.setup_url !== null && typeof b.setup_url !== "string") {
    return null;
  }
  const kindRules: KindRule[] = [];
  for (const r of b.kind_rules) {
    const ok = toRule(r, "kind_id");
    if (ok === null) {
      return null;
    }
    kindRules.push({ kind_id: ok.id, ...ok.rule });
  }
  const dateRules: DateRule[] = [];
  for (const r of b.date_rules) {
    const ok = toRule(r, "birthday_id");
    if (ok === null) {
      return null;
    }
    dateRules.push({ birthday_id: ok.id, ...ok.rule });
  }
  return { kind_rules: kindRules, date_rules: dateRules, setup_url: b.setup_url };
};

export const validateSettings: Validate<Settings> = (b) => toSettings(b);
export const validateBirthday: Validate<Birthday> = (b) => toBirthday(b);
export const validateBirthdays: Validate<Birthday[]> = (b) => {
  if (!isRecord(b) || !Array.isArray(b.birthdays)) {
    return null;
  }
  const out: Birthday[] = [];
  for (const item of b.birthdays) {
    const d = toBirthday(item);
    if (d === null) {
      return null;
    }
    out.push(d);
  }
  return out;
};
function toKindWithCount(v: unknown): KindWithCount | null {
  const k = toKind(v);
  if (k === null || !isRecord(v) || typeof v.date_count !== "number") {
    return null;
  }
  return { ...k, date_count: v.date_count };
}
export const validateKind: Validate<KindWithCount> = (b) => toKindWithCount(b);
export const validateNote: Validate<Note> = (b) => (isNote(b) ? b : null);
export const validateKinds: Validate<KindWithCount[]> = (b) => {
  if (!isRecord(b) || !Array.isArray(b.kinds)) {
    return null;
  }
  const out: KindWithCount[] = [];
  for (const item of b.kinds) {
    const k = toKindWithCount(item);
    if (k === null) {
      return null;
    }
    out.push(k);
  }
  return out;
};
export const validateGift: Validate<Gift> = (b) => (isGift(b) ? b : null);
// A missing linked_with is "not linked"; any malformed element invalidates the whole list.
function toLinkedMembers(v: unknown): LinkedMember[] | null {
  if (v === undefined) {
    return [];
  }
  if (!Array.isArray(v)) {
    return null;
  }
  const out: LinkedMember[] = [];
  for (const m of v) {
    if (!isRecord(m) || typeof m.email !== "string" || typeof m.i_cut !== "boolean" || typeof m.sharing !== "boolean") {
      return null;
    }
    out.push({ email: m.email, i_cut: m.i_cut, sharing: m.sharing });
  }
  return out;
}
export const validateDetail: Validate<BirthdayDetail> = (b) => {
  if (!isRecord(b) || !Array.isArray(b.gifts) || !b.gifts.every(isGift)) {
    return null;
  }
  const birthday = toBirthday(b.birthday);
  if (birthday === null) {
    return null;
  }
  if (
    b.shares !== undefined &&
    b.shares !== null &&
    !(Array.isArray(b.shares) && b.shares.every((e) => typeof e === "string"))
  ) {
    return null;
  }
  if (b.notes !== undefined && !(Array.isArray(b.notes) && b.notes.every(isNote))) {
    return null;
  }
  const linked = toLinkedMembers(b.linked_with);
  if (linked === null) {
    return null;
  }
  const detail: BirthdayDetail = {
    birthday,
    shares: (b.shares as string[] | undefined) ?? null,
    gifts: b.gifts as Gift[],
    linked_with: linked,
  };
  if (b.notes !== undefined) {
    detail.notes = b.notes as Note[];
  }
  return detail;
};
export const validateOffsets: Validate<{ offsets: number[] }> = (b) =>
  isRecord(b) && isIntArray(b.offsets) ? { offsets: b.offsets } : null;
export const validateEmail: Validate<{ email: string }> = (b) =>
  isRecord(b) && typeof b.email === "string" ? { email: b.email } : null;

export const validateMembers: Validate<string[]> = (b) =>
  isRecord(b) && Array.isArray(b.members) && b.members.every((m) => typeof m === "string")
    ? (b.members as string[])
    : null;

// A send's outcome: a 201 carries `batch_id`; a 200 with nothing created (every date already linked) has none.
export type SendResult = { batchId: number | null; created: number; skipped: number };
export const validateSend: Validate<SendResult> = (b) => {
  if (!isRecord(b) || !Number.isInteger(b.created) || !Number.isInteger(b.skipped)) {
    return null;
  }
  const created = b.created as number;
  const skipped = b.skipped as number;
  if (created < 0 || skipped < 0) {
    return null;
  }
  // The two outcomes are told apart by body, not status: a batch id means at least one date was created;
  // no batch id means nothing was created and at least one date was skipped.
  if (b.batch_id === undefined) {
    return created === 0 && skipped >= 1 ? { batchId: null, created, skipped } : null;
  }
  const batchId = b.batch_id;
  return typeof batchId === "number" && Number.isInteger(batchId) && batchId >= 1 && created >= 1
    ? { batchId, created, skipped }
    : null;
};

export type NtfyResult = { user_id: string; setup_url: string; password: string | null; settings: Settings };
export const validateNtfy: Validate<NtfyResult> = (b) => {
  if (!isRecord(b) || typeof b.user_id !== "string" || typeof b.setup_url !== "string") {
    return null;
  }
  if (b.password !== null && typeof b.password !== "string") {
    return null;
  }
  const settings = toSettings(b.settings);
  return settings === null ? null : { user_id: b.user_id, setup_url: b.setup_url, password: b.password, settings };
};

export type NtfyReset = { password: string; setup_url: string; settings: Settings };
export const validateNtfyReset: Validate<NtfyReset> = (b) => {
  if (!isRecord(b) || typeof b.password !== "string" || typeof b.setup_url !== "string") {
    return null;
  }
  const settings = toSettings(b.settings);
  return settings === null ? null : { password: b.password, setup_url: b.setup_url, settings };
};

export const validateDestinations: Validate<Destination[]> = (b) =>
  isRecord(b) && Array.isArray(b.destinations) && b.destinations.every(isDestination)
    ? (b.destinations as Destination[])
    : null;

export type DestinationCreated = { destination: Destination; signing_secret: string | null; settings: Settings };
export const validateDestinationCreated: Validate<DestinationCreated> = (b) => {
  if (!isRecord(b) || !isDestination(b.destination)) {
    return null;
  }
  if (b.signing_secret !== undefined && typeof b.signing_secret !== "string") {
    return null;
  }
  const settings = toSettings(b.settings);
  return settings === null
    ? null
    : { destination: b.destination, signing_secret: (b.signing_secret as string | undefined) ?? null, settings };
};

export type DestinationChecked = { destination: Destination; settings: Settings; gone?: boolean };
export const validateDestinationChecked: Validate<DestinationChecked> = (b) => {
  if (!isRecord(b) || !isDestination(b.destination)) {
    return null;
  }
  if ("gone" in b && typeof b.gone !== "boolean") {
    return null;
  }
  const settings = toSettings(b.settings);
  if (settings === null) {
    return null;
  }
  return b.gone === true ? { destination: b.destination, settings, gone: true } : { destination: b.destination, settings };
};

export const validateSettingsOnly: Validate<{ settings: Settings }> = (b) => {
  const settings = isRecord(b) ? toSettings(b.settings) : null;
  return settings === null ? null : { settings };
};

export type IncomingItem = {
  id: number;
  name: string;
  month: number;
  day: number;
  year: number | null;
  yearly: boolean;
  kind_name: string;
};
export type IncomingBatch = {
  id: number;
  sender_email: string;
  link: boolean;
  created_at: string;
  items: IncomingItem[];
};
export type SentBatch = { id: number; email: string; link: boolean; created_at: string; count: number };
export type AcceptResult = { created: number; unlinked: number };

function toIncomingItem(v: unknown): IncomingItem | null {
  if (
    !isRecord(v) ||
    typeof v.id !== "number" ||
    !Number.isInteger(v.id) ||
    typeof v.name !== "string" ||
    typeof v.month !== "number" ||
    typeof v.day !== "number" ||
    !(v.year === null || typeof v.year === "number") ||
    typeof v.yearly !== "boolean" ||
    typeof v.kind_name !== "string"
  ) {
    return null;
  }
  return { id: v.id, name: v.name, month: v.month, day: v.day, year: v.year, yearly: v.yearly, kind_name: v.kind_name };
}

function toIncomingBatch(v: unknown): IncomingBatch | null {
  if (
    !isRecord(v) ||
    typeof v.id !== "number" ||
    !Number.isInteger(v.id) ||
    typeof v.sender_email !== "string" ||
    typeof v.link !== "boolean" ||
    typeof v.created_at !== "string" ||
    !Array.isArray(v.items)
  ) {
    return null;
  }
  const items: IncomingItem[] = [];
  for (const raw of v.items) {
    const item = toIncomingItem(raw);
    if (item === null) {
      return null;
    }
    items.push(item);
  }
  return { id: v.id, sender_email: v.sender_email, link: v.link, created_at: v.created_at, items };
}

function toSentBatch(v: unknown): SentBatch | null {
  if (
    !isRecord(v) ||
    typeof v.id !== "number" ||
    !Number.isInteger(v.id) ||
    typeof v.email !== "string" ||
    typeof v.link !== "boolean" ||
    typeof v.created_at !== "string" ||
    typeof v.count !== "number"
  ) {
    return null;
  }
  return { id: v.id, email: v.email, link: v.link, created_at: v.created_at, count: v.count };
}

function toList<T>(raw: unknown, convert: (v: unknown) => T | null): T[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const out: T[] = [];
  for (const item of raw) {
    const ok = convert(item);
    if (ok === null) {
      return null;
    }
    out.push(ok);
  }
  return out;
}

export const validateIncoming: Validate<IncomingBatch[]> = (b) => (isRecord(b) ? toList(b.batches, toIncomingBatch) : null);
export const validateSent: Validate<SentBatch[]> = (b) => (isRecord(b) ? toList(b.batches, toSentBatch) : null);
export const validateAccept: Validate<AcceptResult> = (b) =>
  isRecord(b) &&
  typeof b.created === "number" &&
  Number.isInteger(b.created) &&
  typeof b.unlinked === "number" &&
  Number.isInteger(b.unlinked)
    ? { created: b.created, unlinked: b.unlinked }
    : null;

function isJSON(res: Response): boolean {
  return (res.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/json");
}

function isServerCode(code: string): code is ServerCode {
  return (SERVER_CODES as readonly string[]).includes(code);
}

async function request<T>(path: string, init: RequestInit, validate: Validate<T>): Promise<ApiResult<T>> {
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

  // 1b. A 204 has no body and no Content-Type: it is success, checked before the JSON Content-Type test.
  if (res.status === 204) {
    return { kind: "ok", data: undefined as T };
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

  // 4. OK payload.
  if (res.ok) {
    const data = validate(body);
    return data === null ? (res.status >= 500 ? UNAVAILABLE : GENERIC) : { kind: "ok", data };
  }

  // 5. A known field or limit error keeps its code; every other JSON error is generic. The code is never shown.
  if (isServerCode(code)) {
    const failure: Failure = { kind: code };
    if (isRecord(body) && typeof body.room === "number" && Number.isInteger(body.room) && body.room >= 0) {
      failure.room = body.room;
    }
    const retry = res.headers.get("Retry-After");
    if (retry !== null && /^\d+$/.test(retry.trim())) {
      failure.retryAfter = Number(retry.trim());
    }
    return failure;
  }
  return GENERIC;
}

const JSON_HEADERS = { "Content-Type": "application/json" };

function get<T>(path: string, validate: Validate<T>, signal?: AbortSignal): Promise<ApiResult<T>> {
  return request(path, { method: "GET", signal }, validate);
}

function send<T>(
  method: string,
  path: string,
  body: unknown,
  validate: Validate<T>,
  signal?: AbortSignal,
): Promise<ApiResult<T>> {
  return request(path, { method, headers: JSON_HEADERS, body: JSON.stringify(body), signal }, validate);
}

const NO_BODY: Validate<undefined> = () => undefined;

export function getMe(): Promise<ApiResult<Me>> {
  return get("/api/me", validateMe);
}

export function postDismissCutoverNotice(): Promise<ApiResult<undefined>> {
  return send("POST", "/api/me/cutover-notice/dismiss", {}, NO_BODY);
}

export function patchSettings(patch: Partial<Prefs>): Promise<ApiResult<Settings>> {
  return send("PATCH", "/api/settings", patch, validateSettings);
}

export function getRouting(): Promise<ApiResult<Routing>> {
  return get("/api/routing", validateRouting);
}

export function putKindRouting(kindId: number, rule: Rule): Promise<ApiResult<Routing>> {
  const body = { ntfy: rule.ntfy, destination_ids: rule.destination_ids };
  return send("PUT", `/api/kinds/${kindId}/routing`, body, validateRouting);
}

export function deleteKindRouting(kindId: number): Promise<ApiResult<undefined>> {
  return send("DELETE", `/api/kinds/${kindId}/routing`, {}, NO_BODY);
}

export function putDateRouting(id: number, rule: Rule): Promise<ApiResult<Routing>> {
  const body = { ntfy: rule.ntfy, destination_ids: rule.destination_ids };
  return send("PUT", `/api/birthdays/${id}/routing`, body, validateRouting);
}

export function deleteDateRouting(id: number): Promise<ApiResult<undefined>> {
  return send("DELETE", `/api/birthdays/${id}/routing`, {}, NO_BODY);
}

export function putDateSendHour(id: number, hour: number): Promise<ApiResult<{ send_hour: number }>> {
  return send("PUT", `/api/birthdays/${id}/send-hour`, { send_hour: hour }, validateSendHour);
}

export function deleteDateSendHour(id: number): Promise<ApiResult<undefined>> {
  return send("DELETE", `/api/birthdays/${id}/send-hour`, {}, NO_BODY);
}

export function putBirthdayKind(id: number, kindId: number): Promise<ApiResult<Birthday>> {
  return send("PUT", `/api/birthdays/${id}/kind`, { kind_id: kindId }, (b) =>
    isRecord(b) ? toBirthday(b.birthday) : null,
  );
}

export function deleteBirthdayKind(id: number): Promise<ApiResult<undefined>> {
  return send("DELETE", `/api/birthdays/${id}/kind`, {}, NO_BODY);
}

export function getBirthdays(): Promise<ApiResult<Birthday[]>> {
  return get("/api/birthdays", validateBirthdays);
}

export function getIncoming(signal?: AbortSignal): Promise<ApiResult<IncomingBatch[]>> {
  return get("/api/birthdays/incoming", validateIncoming, signal);
}

export function getSent(signal?: AbortSignal): Promise<ApiResult<SentBatch[]>> {
  return get("/api/birthdays/sent", validateSent, signal);
}

export function postAcceptIncoming(batchId: number, itemIds: number[]): Promise<ApiResult<AcceptResult>> {
  return send("POST", `/api/birthdays/incoming/${batchId}/accept`, { item_ids: itemIds }, validateAccept);
}

export function postDeclineIncoming(batchId: number): Promise<ApiResult<undefined>> {
  return send("POST", `/api/birthdays/incoming/${batchId}/decline`, {}, NO_BODY);
}

export function deleteSentBatch(batchId: number): Promise<ApiResult<undefined>> {
  return send("DELETE", `/api/birthdays/sent/${batchId}`, {}, NO_BODY);
}

export function getKinds(): Promise<ApiResult<KindWithCount[]>> {
  return get("/api/kinds", validateKinds);
}

export function postKind(b: { name: string; tint: number }): Promise<ApiResult<KindWithCount>> {
  return send("POST", "/api/kinds", b, validateKind);
}

// Creates a kind and hands it to the caller's `upsertKind` on success, so app state is updated even if the calling view unmounts mid-request.
export async function createKind(
  upsertKind: (kind: KindWithCount) => void,
  name: string,
  tint: number,
): Promise<ApiResult<KindWithCount>> {
  const res = await postKind({ name, tint });
  if (res.kind === "ok") {
    upsertKind(res.data);
  }
  return res;
}

// Exactly one of three shapes: the `?: never` keys stop a body that mixes them from typechecking.
export type KindPatch =
  | { gift_ideas: boolean; notes?: never; name?: never; tint?: never }
  | { notes: boolean; gift_ideas?: never; name?: never; tint?: never }
  | { name: string; tint: number; gift_ideas?: never; notes?: never };

export function patchKind(id: number, body: KindPatch): Promise<ApiResult<KindWithCount>> {
  return send("PATCH", `/api/kinds/${id}`, body, validateKind);
}

// target_kind_id is required while the kind owns dates; omitted, the body is {}.
export function deleteKind(id: number, targetKindId?: number): Promise<ApiResult<undefined>> {
  return send("DELETE", `/api/kinds/${id}`, targetKindId === undefined ? {} : { target_kind_id: targetKindId }, NO_BODY);
}

export function putNote(birthdayId: number, b: { text: string; shared: boolean }): Promise<ApiResult<Note>> {
  return send("PUT", `/api/birthdays/${birthdayId}/note`, b, validateNote);
}

export function deleteNote(birthdayId: number): Promise<ApiResult<undefined>> {
  return send("DELETE", `/api/birthdays/${birthdayId}/note`, {}, NO_BODY);
}

export type NewBirthday = {
  name: string;
  month: number;
  day: number;
  year?: number;
  offsets: number[];
  kind_id?: number;
  yearly?: boolean;
  send_hour?: number;
};

export function postBirthday(b: NewBirthday): Promise<ApiResult<Birthday>> {
  return send("POST", "/api/birthdays", b, validateBirthday);
}

export function getBirthday(id: number): Promise<ApiResult<BirthdayDetail>> {
  return get(`/api/birthdays/${id}`, validateDetail);
}

export function putBirthday(
  id: number,
  b: { name: string; month: number; day: number; year: number | null; kind_id?: number; yearly?: boolean },
): Promise<ApiResult<Birthday>> {
  // JSON.stringify drops undefined fields, so kind_id and yearly are sent only when defined.
  return send("PUT", `/api/birthdays/${id}`, b, validateBirthday);
}

export function deleteBirthday(id: number): Promise<ApiResult<undefined>> {
  return send("DELETE", `/api/birthdays/${id}`, {}, NO_BODY);
}

// Moves every id to one kind in a single all-or-nothing call (shared ids get the viewer's own kind override).
export function postBulkKind(ids: number[], kindId: number): Promise<ApiResult<undefined>> {
  return send("POST", "/api/birthdays/kind", { ids, kind_id: kindId }, NO_BODY);
}

export function putReminders(id: number, offsets: number[]): Promise<ApiResult<{ offsets: number[] }>> {
  return send("PUT", `/api/birthdays/${id}/reminders`, { offsets }, validateOffsets);
}

export function searchMembers(birthdayId: number, q: string): Promise<ApiResult<string[]>> {
  return get(`/api/members?q=${encodeURIComponent(q)}&birthday=${birthdayId}`, validateMembers);
}

// `request` treats a 204 as success with no data; these two calls always carry a body, so a 204 is an unexpected shape.
function requireData<T>(res: ApiResult<T>): ApiResult<T> {
  return res.kind === "ok" && res.data === undefined ? GENERIC : res;
}

export async function searchRecipients(q: string, signal?: AbortSignal): Promise<ApiResult<string[]>> {
  return requireData(await get(`/api/members/recipients?q=${encodeURIComponent(q)}`, validateMembers, signal));
}

export async function postSend(body: { ids: number[]; email: string; link: boolean }): Promise<ApiResult<SendResult>> {
  return requireData(await send("POST", "/api/birthdays/send", body, validateSend));
}

export function postShare(id: number, email: string): Promise<ApiResult<{ email: string }>> {
  return send("POST", `/api/birthdays/${id}/shares`, { email }, validateEmail);
}

export function putLinkedWith(id: number, email: string, sharing: boolean): Promise<ApiResult<undefined>> {
  return send("PUT", `/api/birthdays/${id}/linked-with`, { email, sharing }, NO_BODY);
}

export function deleteLink(id: number): Promise<ApiResult<undefined>> {
  return send("DELETE", `/api/birthdays/${id}/link`, {}, NO_BODY);
}

export function deleteShare(id: number, email: string): Promise<ApiResult<undefined>> {
  return send("DELETE", `/api/birthdays/${id}/shares`, { email }, NO_BODY);
}

export function postGift(id: number, text: string, shared?: boolean): Promise<ApiResult<Gift>> {
  return send("POST", `/api/birthdays/${id}/gifts`, shared === undefined ? { text } : { text, shared }, validateGift);
}

export function patchGift(id: number, shared: boolean): Promise<ApiResult<Gift>> {
  return send("PATCH", `/api/gifts/${id}`, { shared }, validateGift);
}

export function deleteGift(id: number): Promise<ApiResult<undefined>> {
  return send("DELETE", `/api/gifts/${id}`, {}, NO_BODY);
}

export function postNtfy(): Promise<ApiResult<NtfyResult>> {
  return send("POST", "/api/notify/ntfy", {}, validateNtfy);
}

export function postNtfyReset(): Promise<ApiResult<NtfyReset>> {
  return send("POST", "/api/notify/ntfy/reset", {}, validateNtfyReset);
}

export function postNtfyTest(): Promise<ApiResult<{ settings: Settings }>> {
  return send("POST", "/api/notify/ntfy/test", {}, validateSettingsOnly);
}

export function postDestinationTest(id: number): Promise<ApiResult<{ settings: Settings }>> {
  return send("POST", `/api/notify/destinations/${id}/test`, {}, validateSettingsOnly);
}

// Sends this date's real reminder, now, to one of the person's own devices (a `test-` key; never the real reminder).
export function postDateTest(birthdayId: number, destinationId: number): Promise<ApiResult<undefined>> {
  return send("POST", `/api/birthdays/${birthdayId}/test`, { destination_id: destinationId }, NO_BODY);
}

export function getDestinations(signal?: AbortSignal): Promise<ApiResult<Destination[]>> {
  return get("/api/notify/destinations", validateDestinations, signal);
}

export function postDestination(d: {
  kind: "discord" | "webhook";
  label: string;
  url: string;
}): Promise<ApiResult<DestinationCreated>> {
  return send("POST", "/api/notify/destinations", d, validateDestinationCreated);
}

export type WebPushKey = { state: "enabled"; public_key: string } | { state: "disabled" } | { state: "unavailable" };
const validateWebPushKey: Validate<WebPushKey> = (b) => {
  if (!isRecord(b)) {
    return null;
  }
  if (b.state === "enabled") {
    return typeof b.public_key === "string" && b.public_key !== "" ? { state: "enabled", public_key: b.public_key } : null;
  }
  return b.state === "disabled" || b.state === "unavailable" ? { state: b.state } : null;
};

export function getWebPushKey(signal?: AbortSignal): Promise<ApiResult<WebPushKey>> {
  return get("/api/notify/webpush-key", validateWebPushKey, signal);
}

export type WebPushRegistration = {
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
  device: string;
  replaces?: number;
};
const validateWebPushCreated: Validate<DestinationCreated> = (b) => {
  const created = validateDestinationCreated(b);
  return created !== null && created.destination.kind === "webpush" ? created : null;
};

export function postWebPush(b: WebPushRegistration, signal?: AbortSignal): Promise<ApiResult<DestinationCreated>> {
  return send("POST", "/api/notify/webpush", b, validateWebPushCreated, signal);
}

export function checkDestination(id: number): Promise<ApiResult<DestinationChecked>> {
  return send("POST", `/api/notify/destinations/${id}/check`, {}, validateDestinationChecked);
}

export function deleteDestination(id: number, signal?: AbortSignal): Promise<ApiResult<{ settings: Settings }>> {
  return send("DELETE", `/api/notify/destinations/${id}`, {}, validateSettingsOnly, signal);
}
