// The demo JSON API behind the `/api` gate (go-react `server.go` and `members.go`, fastapi-react `api.py`): me, items,
// tasks, members.
//
// By the time a handler runs the gate has applied no-store, Access and record-member and put the viewer's email in the
// context. The POST routes run the guard first (403, 415 and a declared-length 413), then read the body through
// `readCapped` (never `c.req.json()` on an unbounded body). Failures are logged by class only, never the message (a driver
// error can quote a viewer's email or a query value).
import { QueueFull } from "../appplatform/enqueue.js";
import { retryAfterSeconds, WindowLimiter } from "../appplatform/limiter.js";
import { normalizeNotifyEmail, readBody, refuseStateChange } from "./http.js";
import { errorClass } from "./log.js";
import type { ApiRegistrar, Deps } from "./main.js";
import {
  goTrim,
  MAX_MEMBER_SUGGESTIONS,
  MEMBER_SEARCH_LIMIT,
  MEMBER_SEARCH_WINDOW_S,
  normalizeMemberPrefix,
  prefixUpper,
} from "./members.js";
import { addPhone, registerNotify } from "./notify.js";
import { jsonError } from "./replies.js";
import type { Item } from "./store.js";

export const MAX_TEXT_CODE_POINTS = 200;

const DECODER = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

interface ItemJson {
  id: number;
  text: string;
  created_by: string;
  source: string;
  created_at: string;
}

/** The item as the page reads it. An id above `Number.MAX_SAFE_INTEGER` cannot be a JSON number: it throws, which every
 *  caller treats as a store failure. `created_at` is RFC 3339 UTC, whole seconds. */
export function itemJson(item: Item): ItemJson {
  if (item.id > BigInt(Number.MAX_SAFE_INTEGER) || item.id < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError("item id is not a safe integer");
  }
  const created = item.createdAt.toISOString().slice(0, 19) + "Z";
  return { id: Number(item.id), text: item.text, created_by: item.createdBy, source: item.source, created_at: created };
}

/** The trimmed text of `{"text": "..."}`, or null when the body is not that or the text is not 1-200 code points without
 *  a NUL (Postgres text cannot hold one). */
export function parseText(body: Uint8Array): string | null {
  let doc: unknown;
  try {
    // Invalid UTF-8 becomes U+FFFD as in Go's decoder.
    doc = JSON.parse(DECODER.decode(body));
  } catch {
    return null;
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return null;
  const raw = (doc as Record<string, unknown>)["text"];
  if (typeof raw !== "string") return null;
  const text = goTrim(raw.replace(/\p{Cs}/gu, "�")); // Go decodes a lone surrogate escape to U+FFFD
  const length = [...text].length;
  if (length < 1 || length > MAX_TEXT_CODE_POINTS || text.includes("\u0000")) return null;
  return text;
}

export { normalizeNotifyEmail };

export function registerApi(api: ApiRegistrar, deps: Deps): void {
  const notifsEnabled = deps.declaredApp.notifs;
  const memberLimiter = new WindowLimiter(MEMBER_SEARCH_LIMIT, MEMBER_SEARCH_WINDOW_S, {
    clock: deps.monotonic ?? ((): number => deps.clock() / 1000),
  });

  api.route("GET", "/api/me", async (c) => {
    const email = c.get("email");
    if (!email) return jsonError(c, 401, "unauthenticated"); // unreachable behind the gate; fail closed anyway
    const out: Record<string, unknown> = { email, notifs: notifsEnabled };
    // The phone section is optional: a failed read never fails the app load; the page reads a missing phone as "status
    // unavailable".
    if (notifsEnabled) await addPhone(out, deps.store, normalizeNotifyEmail(email), "me", deps.log);
    return c.json(out);
  });

  api.route("GET", "/api/items", async (c) => {
    try {
      const rows = await deps.store.listItems();
      return c.json({ items: rows.map(itemJson) });
    } catch (err) {
      deps.log(`list items failed class=${errorClass(err)}`);
      return jsonError(c, 500, "internal");
    }
  });

  api.route("POST", "/api/items", async (c) => {
    const refused = refuseStateChange(c);
    if (refused !== null) return refused;
    const email = c.get("email");
    if (!email) return jsonError(c, 401, "unauthenticated");
    const body = await readBody(c);
    if (body === null) return jsonError(c, 413, "too_large");
    const text = parseText(body);
    if (text === null) return jsonError(c, 400, "invalid_text");
    try {
      const item = await deps.store.createItem(text, email, "user");
      return c.json(itemJson(item), 201);
    } catch (err) {
      deps.log(`create item failed class=${errorClass(err)}`);
      return jsonError(c, 500, "internal");
    }
  });

  api.route("POST", "/api/tasks", async (c) => {
    const refused = refuseStateChange(c);
    if (refused !== null) return refused;
    const email = c.get("email");
    if (!email) return jsonError(c, 401, "unauthenticated");
    if ((await readBody(c)) === null) return jsonError(c, 413, "too_large"); // the body is ignored, but the cap applies
    try {
      if (deps.enqueuer === null) throw new Error("no enqueuer");
      const id = await deps.enqueuer.enqueue("add-note", { by: email });
      return c.json({ id }, 202);
    } catch (err) {
      if (err instanceof QueueFull) return jsonError(c, 429, "queue_full");
      deps.log(`enqueue failed job=add-note class=${errorClass(err)}`);
      return jsonError(c, 500, "queue_error");
    }
  });

  api.route("GET", "/api/members", async (c) => {
    const viewer = c.get("email").trim().toLowerCase();
    if (viewer === "") return jsonError(c, 401, "unauthenticated"); // unreachable behind the gate; fail closed anyway
    const verdict = memberLimiter.allow(viewer);
    if (!verdict.ok) {
      return jsonError(c, 429, "rate_limited", { "Retry-After": String(retryAfterSeconds(verdict.retryAfterS)) });
    }
    let members: string[] = [];
    const q = new URL(c.req.url).searchParams.getAll("q")[0] ?? ""; // the first value, as Go's Query().Get
    const prefix = normalizeMemberPrefix(q);
    if (prefix !== null) {
      try {
        members = await deps.store.searchMembers(prefix, prefixUpper(prefix), viewer, MAX_MEMBER_SUGGESTIONS);
      } catch (err) {
        deps.log(`search members failed class=${errorClass(err)}`);
        return jsonError(c, 500, "internal");
      }
    }
    return c.json({ members });
  });

  // With `notifs: true` only; without the flag the paths fall to the gate's JSON 404 (and stay out of the 405 table).
  if (notifsEnabled) registerNotify(api, deps);
}
