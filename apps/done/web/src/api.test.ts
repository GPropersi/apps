import { afterEach, describe, expect, it, vi } from "vitest";
import {
  call,
  createItem,
  getHome,
  getItem,
  getSettings,
  listItems,
  patchSettings,
  readMe,
  searchMembers,
  updateItem,
  validateItem,
  validateItems,
  validateMe,
  validateMembers,
  validateSettings,
} from "./api";
import type { ItemInput } from "./api";

const HTML = { "Content-Type": "text/html; charset=utf-8" };
const JSON_CT = { "Content-Type": "application/json" };

function respond(body: string | null, status: number, headers: Record<string, string>) {
  const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status, headers }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const SETTINGS = {
  time_zone: "UTC",
  day_ends_at: 0,
  week_start: "mon",
  tap_mode: "tap",
  celebration: "always",
  haptics: true,
  tile_look: "tint",
  scheme: "confetti",
  is_default: true,
};
const ITEM = {
  id: 7,
  name: "Read",
  emoji: "📚",
  color: 2,
  mode: "once",
  target_kind: "none",
  target_value: null,
  daily_goal: null,
  sharing_mode: "private",
  archived: false,
  has_logs: false,
};
const INPUT: ItemInput = {
  name: "Read",
  emoji: "📚",
  color: 2,
  mode: "once",
  target_kind: "none",
  target_value: null,
  daily_goal: null,
};

const keep = (b: unknown): unknown => b;
const callJson = () => call("/api/x", { method: "GET" }, (b) => keep(b));
const pass = (b: unknown) => b;

describe("call() classification", () => {
  it.each([200, 201])("%i with a valid JSON body is ok", async (status) => {
    respond('{"a":1}', status, JSON_CT);
    expect(await callJson()).toEqual({ kind: "ok", status, data: { a: 1 } });
  });

  it("an ok body that fails validation is an error with a null code", async () => {
    respond('{"a":1}', 200, JSON_CT);
    expect(await call("/x", { method: "GET" }, () => null)).toEqual({
      kind: "error",
      status: 200,
      code: null,
      field: null,
      retryAfter: null,
    });
  });

  it.each([
    ["a non-JSON 200", "<html/>", 200],
    ["a non-JSON 401", "<html/>", 401],
    ["a non-JSON 403", "<html/>", 403],
  ])("%s is session expired", async (_n, body, status) => {
    respond(body, status, HTML);
    expect(await callJson()).toEqual({ kind: "session", reason: "expired" });
  });

  it("an opaque redirect is session expired", async () => {
    const res = new Response(null, { status: 200, headers: HTML });
    Object.defineProperty(res, "type", { value: "opaqueredirect" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res));
    expect(await callJson()).toEqual({ kind: "session", reason: "expired" });
  });

  it("a JSON 401 unauthenticated is session unauthenticated", async () => {
    respond('{"error":"unauthenticated"}', 401, JSON_CT);
    expect(await callJson()).toEqual({ kind: "session", reason: "unauthenticated" });
  });

  it("a JSON 403 cross_site is a permanent error, not a session", async () => {
    respond('{"error":"cross_site"}', 403, JSON_CT);
    expect(await callJson()).toEqual({ kind: "error", status: 403, code: "cross_site", field: null, retryAfter: null });
  });

  it("a network throw is unavailable with null status and retryAfter", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    expect(await callJson()).toEqual({ kind: "unavailable", status: null, retryAfter: null });
  });

  it.each([502, 503, 504])("%i is unavailable keeping the status", async (status) => {
    respond("<html/>", status, HTML);
    expect(await callJson()).toEqual({ kind: "unavailable", status, retryAfter: null });
  });

  it("a non-JSON 500 is unavailable", async () => {
    respond("oops", 500, HTML);
    expect(await callJson()).toEqual({ kind: "unavailable", status: 500, retryAfter: null });
  });

  it("a 503 with Retry-After 7 keeps 7", async () => {
    respond("<html/>", 503, { ...HTML, "Retry-After": "7" });
    expect(await callJson()).toEqual({ kind: "unavailable", status: 503, retryAfter: 7 });
  });

  it.each([404, 429])("a non-JSON %i is an error with a null code", async (status) => {
    respond("nope", status, { ...HTML, "Retry-After": "3" });
    expect(await callJson()).toEqual({ kind: "error", status, code: null, field: null, retryAfter: 3 });
  });

  it("a JSON 500 is an error", async () => {
    respond('{"error":"internal"}', 500, JSON_CT);
    expect(await callJson()).toEqual({ kind: "error", status: 500, code: "internal", field: null, retryAfter: null });
  });

  it("a JSON 500 whose body does not parse is unavailable; a JSON 400 that does not parse is an error", async () => {
    respond("{not json", 500, JSON_CT);
    expect(await callJson()).toEqual({ kind: "unavailable", status: 500, retryAfter: null });
    respond("{not json", 400, JSON_CT);
    expect(await callJson()).toEqual({ kind: "error", status: 400, code: null, field: null, retryAfter: null });
  });

  it("a 400 keeps its code and field; a missing or non-string field is null", async () => {
    respond('{"error":"invalid","field":"name"}', 400, JSON_CT);
    expect(await callJson()).toEqual({ kind: "error", status: 400, code: "invalid", field: "name", retryAfter: null });
    respond('{"error":"invalid"}', 400, JSON_CT);
    expect(await callJson()).toEqual({ kind: "error", status: 400, code: "invalid", field: null, retryAfter: null });
    respond('{"error":"invalid","field":5}', 400, JSON_CT);
    expect(await callJson()).toEqual({ kind: "error", status: 400, code: "invalid", field: null, retryAfter: null });
  });

  it.each([
    [409, "mode_locked"],
    [409, "too_many_items"],
    [404, "not_found"],
  ])("%i %s keeps its code", async (status, code) => {
    respond(JSON.stringify({ error: code }), status, JSON_CT);
    expect(await callJson()).toEqual({ kind: "error", status, code, field: null, retryAfter: null });
  });

  it("a 429 keeps Retry-After from the header: a number, else null", async () => {
    respond('{"error":"rate_limited"}', 429, { ...JSON_CT, "Retry-After": "7" });
    expect(await callJson()).toEqual({ kind: "error", status: 429, code: "rate_limited", field: null, retryAfter: 7 });
    respond('{"error":"rate_limited"}', 429, { ...JSON_CT, "Retry-After": "soon" });
    expect(await callJson()).toEqual({ kind: "error", status: 429, code: "rate_limited", field: null, retryAfter: null });
  });

  it("writes send JSON Content-Type, same-origin credentials and a manual redirect", async () => {
    const fetchMock = respond('{"a":1}', 200, JSON_CT);
    await call("/api/x", { method: "POST", body: "{}" }, pass);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect(init.credentials).toBe("same-origin");
    expect(init.redirect).toBe("manual");
  });

  it("a request still pending at 15 s is unavailable", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    const result = callJson();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await result).toEqual({ kind: "unavailable", status: null, retryAfter: null });
  });

  it("a body read that hangs until the signal aborts is unavailable at 15 s", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn((_p: string, init?: RequestInit) => {
        const res = new Response("{}", { status: 200, headers: JSON_CT });
        res.json = () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          });
        return Promise.resolve(res);
      }),
    );
    const result = callJson();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await result).toEqual({ kind: "unavailable", status: null, retryAfter: null });
  });
});

const HOME_ITEM = {
  ...ITEM,
  members: [{ email: "a@b.c", pending: false }],
  today: { done: true, count: 1, day_total: 1, by: [{ email: "a@b.c", count: 1 }] },
  week: { start: "2026-12-28", progress: 2, target: 4 },
};
const HOME = { today: "2026-12-30", settings: SETTINGS, items: [HOME_ITEM] };

describe("getHome", () => {
  it("reads /api/home and validates a full body (week null allowed)", async () => {
    const fetchMock = respond(JSON.stringify(HOME), 200, JSON_CT);
    expect(await getHome()).toEqual({ kind: "ok", status: 200, data: HOME });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/home");
    respond(JSON.stringify({ ...HOME, items: [{ ...HOME_ITEM, week: null }] }), 200, JSON_CT);
    const r = await getHome();
    expect(r.kind === "ok" && r.data.items[0]?.week === null).toBe(true);
    respond(JSON.stringify({ ...HOME, items: [] }), 200, JSON_CT);
    expect(await getHome()).toEqual({ kind: "ok", status: 200, data: { ...HOME, items: [] } });
  });

  it.each([
    ["missing today", { ...HOME, today: undefined }],
    ["wrong-typed today", { ...HOME, today: 5 }],
    ["missing settings", { ...HOME, settings: undefined }],
    ["bad settings", { ...HOME, settings: { ...SETTINGS, tap_mode: "x" } }],
    ["items not an array", { ...HOME, items: {} }],
    ["bad item", { ...HOME, items: [{ ...HOME_ITEM, id: "7" }] }],
    ["missing members", { ...HOME, items: [{ ...HOME_ITEM, members: undefined }] }],
    ["bad member", { ...HOME, items: [{ ...HOME_ITEM, members: [{ email: "a" }] }] }],
    ["missing today block", { ...HOME, items: [{ ...HOME_ITEM, today: undefined }] }],
    ["today.done wrong type", { ...HOME, items: [{ ...HOME_ITEM, today: { ...HOME_ITEM.today, done: 1 } }] }],
    ["today.by not an array", { ...HOME, items: [{ ...HOME_ITEM, today: { ...HOME_ITEM.today, by: null } }] }],
    ["today.by entry bad", { ...HOME, items: [{ ...HOME_ITEM, today: { ...HOME_ITEM.today, by: [{ email: "a" }] } }] }],
    ["week missing", { ...HOME, items: [{ ...HOME_ITEM, week: undefined }] }],
    ["week missing target", { ...HOME, items: [{ ...HOME_ITEM, week: { start: "2026-12-28", progress: 1 } }] }],
    ["not an object", []],
  ])("%s gives error with code null", async (_name, body) => {
    respond(JSON.stringify(body), 200, JSON_CT);
    expect(await getHome()).toEqual({ kind: "error", status: 200, code: null, field: null, retryAfter: null });
  });

  it("a 401 unauthenticated answers session", async () => {
    respond('{"error":"unauthenticated"}', 401, JSON_CT);
    expect(await getHome()).toEqual({ kind: "session", reason: "unauthenticated" });
  });
});

describe("endpoint functions", () => {
  it("readMe, getSettings and listItems read their paths and validate", async () => {
    const fetchMock = vi.fn((path: string) =>
      Promise.resolve(
        new Response(
          JSON.stringify(path === "/api/me" ? { email: "a@b.c" } : path === "/api/settings" ? SETTINGS : { items: [ITEM] }),
          { status: 200, headers: JSON_CT },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await readMe()).toEqual({ kind: "ok", status: 200, data: { email: "a@b.c" } });
    expect(await getSettings()).toEqual({ kind: "ok", status: 200, data: SETTINGS });
    expect(await listItems()).toEqual({ kind: "ok", status: 200, data: [ITEM] });
  });

  it("listItems resolves an empty list", async () => {
    respond('{"items":[]}', 200, JSON_CT);
    expect(await listItems()).toEqual({ kind: "ok", status: 200, data: [] });
  });

  it("getItem, createItem and updateItem use the right method, path and body", async () => {
    const fetchMock = respond(JSON.stringify(ITEM), 200, JSON_CT);
    await getItem(7);
    await createItem(INPUT);
    fetchMock.mockResolvedValue(new Response(JSON.stringify(ITEM), { status: 200, headers: JSON_CT }));
    await updateItem(7, INPUT);
    const sent = fetchMock.mock.calls.map((c) => `${(c[1] as RequestInit).method} ${String(c[0])}`);
    expect(sent).toEqual(["GET /api/items/7", "POST /api/items", "PUT /api/items/7"]);
    expect((fetchMock.mock.calls[1]?.[1] as RequestInit).body).toBe(JSON.stringify(INPUT));
  });

  it("patchSettings sends a PATCH with the given fields and throws on an empty patch", async () => {
    const fetchMock = respond(JSON.stringify(SETTINGS), 200, JSON_CT);
    await patchSettings({ haptics: false });
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("PATCH");
    expect(init.body).toBe('{"haptics":false}');
    expect(() => patchSettings({})).toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("validators", () => {
  it("accept the documented shapes", () => {
    expect(validateSettings(SETTINGS) !== null).toBe(true);
    expect(validateItem(ITEM) !== null).toBe(true);
    expect(validateItems({ items: [ITEM] })?.length).toBe(1);
  });

  it("reject a bad shape", () => {
    expect(validateSettings({ ...SETTINGS, scheme: "neon" })).toBeNull();
    expect(validateSettings({ ...SETTINGS, haptics: "yes" })).toBeNull();
    expect(validateSettings(null)).toBeNull();
    expect(validateItem({ ...ITEM, mode: "many" })).toBeNull();
    expect(validateItem({ ...ITEM, target_value: "3" })).toBeNull();
    expect(validateItems({ items: null })).toBeNull();
    expect(validateItems({ items: [{ id: 1 }] })).toBeNull();
    expect(validateItems([])).toBeNull();
  });
});

describe("api result mapping", () => {
  it("maps a network TypeError to unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    expect(await searchMembers("ab")).toEqual({ kind: "unavailable" });
  });

  it("maps a non-TypeError fetch rejection to unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("boom")));
    expect(await searchMembers("ab")).toEqual({ kind: "unavailable" });
  });

  it.each([502, 503, 504])("maps %i with an HTML body to unavailable", async (status) => {
    respond("<html>down</html>", status, HTML);
    expect(await searchMembers("ab")).toEqual({ kind: "unavailable" });
  });

  it("maps a 503 with a JSON body to unavailable", async () => {
    respond('{"error":"x"}', 503, JSON_CT);
    expect(await searchMembers("ab")).toEqual({ kind: "unavailable" });
  });

  it("maps a 200 HTML body to session_expired", async () => {
    respond("<html>login</html>", 200, HTML);
    expect(await searchMembers("ab")).toEqual({ kind: "session_expired" });
  });

  it("maps a 401 HTML body to session_expired", async () => {
    respond("<html>login</html>", 401, HTML);
    expect(await searchMembers("ab")).toEqual({ kind: "session_expired" });
  });

  it("maps a 403 HTML body to session_expired", async () => {
    respond("<html>denied</html>", 403, HTML);
    expect(await searchMembers("ab")).toEqual({ kind: "session_expired" });
  });

  it("maps an opaque redirect to session_expired", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ status: 0, ok: false, type: "opaqueredirect", headers: new Headers() }),
    );
    expect(await searchMembers("ab")).toEqual({ kind: "session_expired" });
  });

  it("maps a 520 HTML body to unavailable", async () => {
    respond("<html>cf</html>", 520, HTML);
    expect(await searchMembers("ab")).toEqual({ kind: "unavailable" });
  });

  it("maps a 500 plain-text body to unavailable", async () => {
    respond("boom", 500, { "Content-Type": "text/plain" });
    expect(await searchMembers("ab")).toEqual({ kind: "unavailable" });
  });

  it("maps a 404 HTML body to generic", async () => {
    respond("<html>nf</html>", 404, HTML);
    expect(await searchMembers("ab")).toEqual({ kind: "generic" });
  });

  it("maps a body with no Content-Type on a 404 to generic", async () => {
    respond(null, 404, {});
    expect(await searchMembers("ab")).toEqual({ kind: "generic" });
  });

  it("maps a JSON 401 unauthenticated to unauthenticated", async () => {
    respond('{"error":"unauthenticated"}', 401, JSON_CT);
    expect(await searchMembers("ab")).toEqual({ kind: "unauthenticated" });
  });

  it("maps any other JSON 401 or 403 to generic", async () => {
    respond('{"error":"other"}', 401, JSON_CT);
    expect(await searchMembers("ab")).toEqual({ kind: "generic" });
    respond('{"error":"cross_site"}', 403, JSON_CT);
    expect(await searchMembers("ab")).toEqual({ kind: "generic" });
  });

  it("counts application/json; charset=utf-8 as JSON", async () => {
    respond('{"members":["a@example.com"]}', 200, { "Content-Type": "application/json; charset=utf-8" });
    expect(await searchMembers("ab")).toEqual({ kind: "ok", data: ["a@example.com"] });
  });

  it("maps invalid_text to its own result and any other 429 to generic", async () => {
    respond('{"error":"invalid_text"}', 400, JSON_CT);
    expect(await searchMembers("ab")).toEqual({ kind: "invalid_text" });
    respond('{"error":"slow_down"}', 429, JSON_CT);
    expect(await searchMembers("ab")).toEqual({ kind: "generic" });
  });

  it("maps a JSON 500 to generic and the code is not exposed", async () => {
    respond('{"error":"internal"}', 500, JSON_CT);
    expect(await searchMembers("ab")).toEqual({ kind: "generic" });
  });

  it.each([
    [200, "generic"],
    [404, "generic"],
    [500, "unavailable"],
  ])("maps a JSON content type with a truncated body at %i to %s", async (status, kind) => {
    respond('{"members":', status, JSON_CT);
    expect(await searchMembers("ab")).toEqual({ kind });
  });

  it("maps a 200 body of the wrong shape to generic", async () => {
    respond('{"members":5}', 200, JSON_CT);
    expect(await searchMembers("ab")).toEqual({ kind: "generic" });
  });

  it.each([
    [401, "session_expired"],
    [520, "unavailable"],
  ])("never reads the body of a non-JSON %i", async (status, kind) => {
    const res = new Response("<html></html>", { status, headers: HTML });
    vi.spyOn(res, "json").mockRejectedValue(new Error("read the body"));
    vi.spyOn(res, "text").mockRejectedValue(new Error("read the body"));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res));
    expect(await searchMembers("ab")).toEqual({ kind });
  });

  it("maps default text/plain 200 and 401 responses to session_expired", async () => {
    respond("ok", 200, {});
    expect(await searchMembers("ab")).toEqual({ kind: "session_expired" });
    respond("no", 401, {});
    expect(await searchMembers("ab")).toEqual({ kind: "session_expired" });
  });
});

describe("api requests", () => {
  it("sends same-origin credentials and manual redirects", async () => {
    const f = respond('{"members":[]}', 200, JSON_CT);
    await searchMembers("ab");
    expect(f.mock.calls[0][0]).toBe("/api/members?q=ab");
    expect(f.mock.calls[0][1]).toMatchObject({ credentials: "same-origin", redirect: "manual", method: "GET" });
  });
});

describe("validateMe", () => {
  it("accepts {email} and ignores extra fields", () => {
    expect(validateMe({ email: "a@example.com" })).toEqual({ email: "a@example.com" });
    expect(validateMe({ email: "a@example.com", notifs: true, phone: { ntfy: true } })).toEqual({
      email: "a@example.com",
    });
  });

  it("rejects a missing, empty or non-string email", () => {
    expect(validateMe({})).toBeNull();
    expect(validateMe({ email: "" })).toBeNull();
    expect(validateMe({ email: 5 })).toBeNull();
    expect(validateMe(null)).toBeNull();
    expect(validateMe(["a@example.com"])).toBeNull();
  });
});

describe("member search", () => {
  it("sends a GET with the value URL-encoded and returns the array", async () => {
    const f = respond('{"members":["a+b@x.test"]}', 200, JSON_CT);
    expect(await searchMembers("a+b@x.test")).toEqual({ kind: "ok", data: ["a+b@x.test"] });
    expect(f.mock.calls[0][0]).toBe("/api/members?q=a%2Bb%40x.test");
    expect(f.mock.calls[0][1]).toMatchObject({ method: "GET", credentials: "same-origin", redirect: "manual" });
  });

  it("maps a wrong-shape 200 to generic and a 429 rate_limited to its own kind", async () => {
    respond('{"members":"nope"}', 200, JSON_CT);
    expect(await searchMembers("ab")).toEqual({ kind: "generic" });
    respond('{"error":"rate_limited"}', 429, JSON_CT);
    expect(await searchMembers("ab")).toEqual({ kind: "rate_limited" });
  });

  it("validateMembers accepts an empty or string array and rejects everything else", () => {
    expect(validateMembers({ members: [] })).toEqual([]);
    expect(validateMembers({ members: ["a@x.test", "b@x.test"] })).toEqual(["a@x.test", "b@x.test"]);
    expect(validateMembers(null)).toBeNull();
    expect(validateMembers({})).toBeNull();
    expect(validateMembers({ members: "a@x.test" })).toBeNull();
    expect(validateMembers({ members: ["a@x.test", 5] })).toBeNull();
    expect(validateMembers(["a@x.test"])).toBeNull();
  });
});
