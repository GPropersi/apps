import { afterEach, describe, expect, it, vi } from "vitest";
import { classify, defaultLogSender, postLog, serializeOp, validateLogResponse } from "./writeClient";
import type { LogOp, LogResponse, WriteResult } from "./writeClient";

const JSON_CT = { "Content-Type": "application/json" };
const HTML_CT = { "Content-Type": "text/html; charset=utf-8" };

const RESPONSE: LogResponse = {
  v: 1,
  op_id: "op-1",
  day: "2026-12-30",
  done: true,
  count: 1,
  applied_delta: 1,
  day_total: 1,
  note: null,
  week: { start: "2026-12-28", progress: 1, target: 3 },
  goal_reached: false,
  target_reached: false,
  milestone_reached: null,
  replayed: false,
};

function op(extra: Partial<LogOp> = {}): LogOp {
  return { v: 1, op_id: "op-1", item_id: 7, kind: "add", day: "2026-12-30", tapped_at: "2026-12-30T10:00:00Z", ...extra };
}

function stub(res: Response | Error) {
  const fetchMock = vi.fn(() => (res instanceof Error ? Promise.reject(res) : Promise.resolve(res)));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const err = (status: number, code: string | null, headers: Record<string, string> = {}) =>
  new Response(code === null ? "{}" : JSON.stringify({ error: code }), { status, headers: { ...JSON_CT, ...headers } });
const opaque = () => {
  const r = new Response(null, { status: 200 });
  Object.defineProperty(r, "type", { value: "opaqueredirect" });
  return r;
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const permanent = (status: number, code: string): WriteResult =>
  ({ kind: "permanent", status, code, field: null }) as WriteResult;
const transient = (status: number | null, code: string | null, retryAfter: number | null = null): WriteResult => ({
  kind: "transient",
  status,
  code,
  retryAfter,
});

describe("postLog classification", () => {
  const rows: [string, () => Response | Error, WriteResult][] = [
    ["200 ok", () => new Response(JSON.stringify(RESPONSE), { status: 200, headers: JSON_CT }), { kind: "ok", status: 200, body: RESPONSE }],
    ["JSON 401 unauthenticated", () => err(401, "unauthenticated"), { kind: "pause", status: null }],
    ["JSON 401 other code", () => err(401, "something_else"), { kind: "pause", status: 401 }],
    ["non-JSON 401", () => new Response("<html>", { status: 401, headers: HTML_CT }), { kind: "pause", status: null }],
    ["non-JSON 403 (Access)", () => new Response("<html>", { status: 403, headers: HTML_CT }), { kind: "pause", status: null }],
    ["non-JSON 200 (Access login page)", () => new Response("<html>", { status: 200, headers: HTML_CT }), { kind: "pause", status: null }],
    ["opaque redirect", opaque, { kind: "pause", status: null }],
    ["JSON 403 cross_site", () => err(403, "cross_site"), permanent(403, "cross_site")],
    ["400 invalid", () => err(400, "invalid"), permanent(400, "invalid")],
    ["400 op_expired", () => err(400, "op_expired"), permanent(400, "op_expired")],
    ["400 future_day", () => err(400, "future_day"), permanent(400, "future_day")],
    ["400 future_tapped_at", () => err(400, "future_tapped_at"), permanent(400, "future_tapped_at")],
    ["400 unknown code", () => err(400, "weird"), permanent(400, "unknown")],
    ["404 not_found", () => err(404, "not_found"), permanent(404, "not_found")],
    ["404 other code", () => err(404, "weird"), permanent(404, "unknown")],
    ["413 too_large", () => err(413, "too_large"), permanent(413, "too_large")],
    ["415 unsupported_media_type", () => err(415, "unsupported_media_type"), permanent(415, "unsupported_media_type")],
    ["408", () => err(408, "timeout"), transient(408, "timeout")],
    ["425", () => err(425, "too_early"), transient(425, "too_early")],
    ["429 without Retry-After", () => err(429, "rate_limited"), transient(429, "rate_limited")],
    ["429 with Retry-After", () => err(429, "rate_limited", { "Retry-After": "12" }), transient(429, "rate_limited", 12)],
    ["JSON 500", () => err(500, "internal"), transient(500, "internal")],
    ["502", () => new Response("<html>", { status: 502, headers: HTML_CT }), transient(502, null)],
    ["503 with Retry-After", () => new Response("<html>", { status: 503, headers: { ...HTML_CT, "Retry-After": "5" } }), transient(503, null, 5)],
    ["504", () => new Response("<html>", { status: 504, headers: HTML_CT }), transient(504, null)],
    ["network error", () => new TypeError("failed"), transient(null, null)],
    ["JSON 200 with a broken body", () => new Response("{not json", { status: 200, headers: JSON_CT }), transient(200, null)],
    ["JSON 200 failing validation", () => new Response('{"v":1}', { status: 200, headers: JSON_CT }), permanent(200, "unknown")],
    ["418", () => err(418, "teapot"), permanent(418, "unknown")],
    ["non-JSON 418", () => new Response("no", { status: 418, headers: HTML_CT }), permanent(418, "unknown")],
  ];

  it.each(rows)("%s", async (_name, make, want) => {
    stub(make());
    expect(await postLog(op())).toEqual(want);
  });

  it("a timeout is transient", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
    const pending = postLog(op());
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toEqual(transient(null, null));
  });

  it("the default sender posts to the item's logs path as JSON", async () => {
    const fetchMock = stub(new Response(JSON.stringify(RESPONSE), { status: 200, headers: JSON_CT }));
    await defaultLogSender.send(op({ item_id: 42 }));
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe("/api/items/42/logs");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).not.toHaveProperty("item_id");
  });
});

describe("classify", () => {
  it("a 2xx error is transient when the body was never read and permanent unknown when it was", () => {
    const r = { kind: "error", status: 200, code: null, field: null, retryAfter: null } as const;
    expect(classify(r, false)).toEqual(transient(200, null));
    expect(classify(r, true)).toEqual(permanent(200, "unknown"));
  });
  it("keeps the field on a permanent result", () => {
    const r = { kind: "error", status: 400, code: "invalid", field: "delta", retryAfter: null } as const;
    expect(classify(r, true)).toEqual({ kind: "permanent", status: 400, code: "invalid", field: "delta" });
  });
});

describe("serializeOp", () => {
  const keys = (o: LogOp) => Object.keys(JSON.parse(serializeOp(o)) as object).sort();
  const base = ["day", "kind", "op_id", "tapped_at", "v"];
  it.each([
    ["add", op({ kind: "add" }), base],
    ["remove", op({ kind: "remove" }), base],
    ["delta", op({ kind: "delta", delta: -2 }), [...base, "delta"]],
    ["set_count", op({ kind: "set_count", count: 3 }), [...base, "count"]],
    ["note", op({ kind: "note", note: "hi" }), [...base, "note"]],
  ])("%s sends exactly its keys and never item_id", (_n, o, want) => {
    expect(keys(o)).toEqual([...want].sort());
  });
  it("set_count sends the key count, and a null note is kept", () => {
    expect(JSON.parse(serializeOp(op({ kind: "set_count", count: 0 })))).toMatchObject({ kind: "set_count", count: 0 });
    expect(JSON.parse(serializeOp(op({ kind: "note", note: null })))).toHaveProperty("note", null);
  });
});

describe("validateLogResponse", () => {
  it("accepts a full body and rejects a missing or wrong-typed field", () => {
    expect(validateLogResponse(RESPONSE)).toEqual(RESPONSE);
    expect(validateLogResponse({ ...RESPONSE, week: null })).toEqual({ ...RESPONSE, week: null });
    expect(validateLogResponse({ ...RESPONSE, milestone_reached: 7 })).toEqual({ ...RESPONSE, milestone_reached: 7 });
    expect(validateLogResponse({ ...RESPONSE, replayed: undefined })).toBeNull();
    expect(validateLogResponse({ ...RESPONSE, week: { start: "x", progress: 1 } })).toBeNull();
    expect(validateLogResponse({ ...RESPONSE, note: 5 })).toBeNull();
    expect(validateLogResponse(null)).toBeNull();
  });
});
