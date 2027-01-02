// Typed API client. Every response lands on exactly one ApiResult. The edge (Traefik errors middleware, Cloudflare
// Access) can answer with HTML for 502-504, 5xx and expired sessions, so the Content-Type is checked before any body
// is read, and nothing here ever rejects.

// Mirrors `colourSchemes` in internal/app/settings.go.
export const COLOR_SCHEMES = ["confetti", "frosting", "candle"] as const;
export type ColorScheme = (typeof COLOR_SCHEMES)[number];

export type Failure =
  | { kind: "unavailable" }
  | { kind: "session_expired" }
  | { kind: "unauthenticated" }
  | { kind: "invalid_text" }
  | { kind: "not_found" }
  | { kind: "rate_limited" }
  | { kind: "generic" };

export type Me = { email: string };

export type ApiResult<T> = { kind: "ok"; data: T } | Failure;

type Validate<T> = (body: unknown) => T | null;

const UNAVAILABLE: Failure = { kind: "unavailable" };
const GENERIC: Failure = { kind: "generic" };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// Only the email counts; any other field is ignored.
export const validateMe: Validate<Me> = (b) =>
  isRecord(b) && typeof b.email === "string" && b.email !== "" ? { email: b.email } : null;

export const validateMembers: Validate<string[]> = (b) =>
  isRecord(b) && Array.isArray(b.members) && b.members.every((m) => typeof m === "string")
    ? (b.members as string[])
    : null;

function isJSON(res: Response): boolean {
  return (res.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/json");
}

// The Access-shape rules, in one place for request() and call(): what a response means before any body is read.
type Shape = "unavailable" | "session_expired" | "other_client" | "json";

function shapeOf(res: Response): Shape {
  // 1. The edge's down page replaces 502-504 whatever the body.
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    return "unavailable";
  }
  // 2. Non-JSON body.
  if (!isJSON(res)) {
    if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403 || res.status === 200) {
      return "session_expired";
    }
    return res.status >= 500 ? "unavailable" : "other_client";
  }
  return "json";
}

async function request<T>(path: string, init: RequestInit, validate: Validate<T>): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(path, { ...init, credentials: "same-origin", redirect: "manual" });
  } catch {
    return UNAVAILABLE; // network TypeError (or anything else fetch throws)
  }

  const shape = shapeOf(res);
  if (shape === "unavailable") {
    return UNAVAILABLE;
  }
  if (shape === "session_expired") {
    return { kind: "session_expired" };
  }
  if (shape === "other_client") {
    return GENERIC;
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

  // 4. OK payload, field error, rate limit.
  if (res.ok) {
    const data = validate(body);
    return data === null ? (res.status >= 500 ? UNAVAILABLE : GENERIC) : { kind: "ok", data };
  }
  if (code === "invalid_text") {
    return { kind: "invalid_text" };
  }
  if (code === "rate_limited") {
    return { kind: "rate_limited" };
  }

  // 5. Every other JSON error. The code is never shown.
  return GENERIC;
}

// ---- call(): the detailed client the forms use (keeps the error code, the field and Retry-After) ----

export type CallResult<T> =
  | { kind: "ok"; status: number; data: T }
  | { kind: "session"; reason: "expired" | "unauthenticated" }
  | { kind: "unavailable"; status: number | null; retryAfter: number | null }
  | { kind: "error"; status: number; code: string | null; field: string | null; retryAfter: number | null };

export const CALL_TIMEOUT_MS = 15_000;

export function retryAfterOf(res: Response): number | null {
  const raw = res.headers.get("Retry-After");
  return raw !== null && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : null;
}

async function readCall<T>(res: Response, validate: Validate<T>): Promise<CallResult<T>> {
  const retryAfter = retryAfterOf(res);
  const shape = shapeOf(res);
  if (shape === "session_expired") {
    return { kind: "session", reason: "expired" };
  }
  if (shape === "unavailable") {
    return { kind: "unavailable", status: res.status, retryAfter };
  }
  if (shape === "other_client") {
    return { kind: "error", status: res.status, code: null, field: null, retryAfter };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return res.status >= 500
      ? { kind: "unavailable", status: res.status, retryAfter }
      : { kind: "error", status: res.status, code: null, field: null, retryAfter };
  }
  const code = isRecord(body) && typeof body.error === "string" ? body.error : null;
  if (res.status === 401 && code === "unauthenticated") {
    return { kind: "session", reason: "unauthenticated" };
  }
  if (res.ok) {
    const data = validate(body);
    return data === null
      ? { kind: "error", status: res.status, code: null, field: null, retryAfter }
      : { kind: "ok", status: res.status, data };
  }
  const field = isRecord(body) && typeof body.field === "string" ? body.field : null;
  return { kind: "error", status: res.status, code, field, retryAfter };
}

// Never rejects. Aborted after CALL_TIMEOUT_MS (the body read included); the race also covers a fetch that ignores the signal.
export async function call<T>(path: string, init: RequestInit, validate: Validate<T>): Promise<CallResult<T>> {
  const ctl = new AbortController();
  const timedOut: CallResult<T> = { kind: "unavailable", status: null, retryAfter: null };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<CallResult<T>>((resolve) => {
    timer = setTimeout(() => {
      ctl.abort();
      resolve(timedOut);
    }, CALL_TIMEOUT_MS);
  });
  const work = (async (): Promise<CallResult<T>> => {
    const write = init.method !== undefined && init.method !== "GET";
    const headers = new Headers(init.headers);
    if (write) {
      headers.set("Content-Type", "application/json");
    }
    try {
      const res = await fetch(path, { ...init, headers, signal: ctl.signal, credentials: "same-origin", redirect: "manual" });
      return await readCall(res, validate);
    } catch {
      return timedOut; // network throw, or an abort
    }
  })();
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

// ---- types and validators ----

export type Settings = {
  time_zone: string;
  day_ends_at: number;
  week_start: string;
  tap_mode: "tap" | "hold";
  celebration: "always" | "goals" | "off";
  haptics: boolean;
  tile_look: "tint" | "strong";
  scheme: ColorScheme;
  is_default: boolean;
};
export type SettingsPatch = Partial<Omit<Settings, "is_default">>;

export type Item = {
  id: number;
  name: string;
  emoji: string;
  color: number;
  mode: "once" | "counts";
  target_kind: "none" | "total" | "days";
  target_value: number | null;
  daily_goal: number | null;
  sharing_mode: string;
  archived: boolean;
  has_logs: boolean;
};
export type ItemInput = Pick<Item, "name" | "emoji" | "color" | "mode" | "target_kind" | "target_value" | "daily_goal">;

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isIntOrNull = (v: unknown): v is number | null => v === null || isInt(v);
const oneOf = (v: unknown, allowed: readonly string[]): boolean => typeof v === "string" && allowed.includes(v);

export const validateSettings: Validate<Settings> = (b) => {
  if (
    !isRecord(b) ||
    typeof b.time_zone !== "string" ||
    !isInt(b.day_ends_at) ||
    typeof b.week_start !== "string" ||
    !oneOf(b.tap_mode, ["tap", "hold"]) ||
    !oneOf(b.celebration, ["always", "goals", "off"]) ||
    typeof b.haptics !== "boolean" ||
    !oneOf(b.tile_look, ["tint", "strong"]) ||
    !oneOf(b.scheme, COLOR_SCHEMES) ||
    typeof b.is_default !== "boolean"
  ) {
    return null;
  }
  return b as unknown as Settings;
};

export const validateItem: Validate<Item> = (b) => {
  if (
    !isRecord(b) ||
    !isInt(b.id) ||
    typeof b.name !== "string" ||
    typeof b.emoji !== "string" ||
    !isInt(b.color) ||
    !oneOf(b.mode, ["once", "counts"]) ||
    !oneOf(b.target_kind, ["none", "total", "days"]) ||
    !isIntOrNull(b.target_value) ||
    !isIntOrNull(b.daily_goal) ||
    typeof b.sharing_mode !== "string" ||
    typeof b.archived !== "boolean" ||
    typeof b.has_logs !== "boolean"
  ) {
    return null;
  }
  return b as unknown as Item;
};

// `{"items": Item[]}`; resolves to the array inside it.
export const validateItems: Validate<Item[]> = (b) => {
  if (!isRecord(b) || !Array.isArray(b.items)) {
    return null;
  }
  const items: Item[] = [];
  for (const raw of b.items) {
    const item = validateItem(raw);
    if (item === null) {
      return null;
    }
    items.push(item);
  }
  return items;
};

// ---- home ----

export type HomeSettings = Settings;
export type HomeMember = { email: string; pending: boolean };
export type HomeToday = { done: boolean; count: number; day_total: number; by: { email: string; count: number }[] };
export type HomeWeek = { start: string; progress: number; target: number };
export type HomeItem = Item & { members: HomeMember[]; today: HomeToday; week: HomeWeek | null };
export type Home = { today: string; settings: HomeSettings; items: HomeItem[] };

export const validateHomeWeek = (w: unknown): HomeWeek | null =>
  isRecord(w) && typeof w.start === "string" && isInt(w.progress) && isInt(w.target)
    ? { start: w.start, progress: w.progress, target: w.target }
    : null;

function validateHomeToday(t: unknown): HomeToday | null {
  if (
    !isRecord(t) ||
    typeof t.done !== "boolean" ||
    !isInt(t.count) ||
    !isInt(t.day_total) ||
    !Array.isArray(t.by)
  ) {
    return null;
  }
  const by: { email: string; count: number }[] = [];
  for (const e of t.by) {
    if (!isRecord(e) || typeof e.email !== "string" || !isInt(e.count)) {
      return null;
    }
    by.push({ email: e.email, count: e.count });
  }
  return { done: t.done, count: t.count, day_total: t.day_total, by };
}

function validateHomeItem(raw: unknown): HomeItem | null {
  const item = validateItem(raw);
  if (item === null || !isRecord(raw) || !Array.isArray(raw.members)) {
    return null;
  }
  const members: HomeMember[] = [];
  for (const m of raw.members) {
    if (!isRecord(m) || typeof m.email !== "string" || typeof m.pending !== "boolean") {
      return null;
    }
    members.push({ email: m.email, pending: m.pending });
  }
  const today = validateHomeToday(raw.today);
  if (today === null) {
    return null;
  }
  let week: HomeWeek | null = null;
  if (raw.week !== null) {
    week = validateHomeWeek(raw.week);
    if (week === null) {
      return null;
    }
  }
  return { ...item, members, today, week };
}

export const validateHome: Validate<Home> = (b) => {
  if (!isRecord(b) || typeof b.today !== "string" || !Array.isArray(b.items)) {
    return null;
  }
  const settings = validateSettings(b.settings);
  if (settings === null) {
    return null;
  }
  const items: HomeItem[] = [];
  for (const raw of b.items) {
    const item = validateHomeItem(raw);
    if (item === null) {
      return null;
    }
    items.push(item);
  }
  return { today: b.today, settings, items };
};

// ---- endpoints ----

export function getHome(): Promise<CallResult<Home>> {
  return call("/api/home", { method: "GET" }, validateHome);
}

export function readMe(): Promise<CallResult<Me>> {
  return call("/api/me", { method: "GET" }, validateMe);
}

export function getSettings(): Promise<CallResult<Settings>> {
  return call("/api/settings", { method: "GET" }, validateSettings);
}

// An empty patch is a programmer error: `{}` is never sent.
export function patchSettings(patch: SettingsPatch): Promise<CallResult<Settings>> {
  if (Object.keys(patch).length === 0) {
    throw new Error("patchSettings needs at least one field");
  }
  return call("/api/settings", { method: "PATCH", body: JSON.stringify(patch) }, validateSettings);
}

export function listItems(): Promise<CallResult<Item[]>> {
  return call("/api/items", { method: "GET" }, validateItems);
}

export function getItem(id: number): Promise<CallResult<Item>> {
  return call(`/api/items/${id}`, { method: "GET" }, validateItem);
}

export function createItem(input: ItemInput): Promise<CallResult<Item>> {
  return call("/api/items", { method: "POST", body: JSON.stringify(input) }, validateItem);
}

export function updateItem(id: number, input: ItemInput): Promise<CallResult<Item>> {
  return call(`/api/items/${id}`, { method: "PUT", body: JSON.stringify(input) }, validateItem);
}

export function searchMembers(q: string): Promise<ApiResult<string[]>> {
  return request("/api/members?q=" + encodeURIComponent(q), { method: "GET" }, validateMembers);
}
