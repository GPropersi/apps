import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkDestination,
  deleteBirthday,
  deleteDestination,
  deleteGift,
  deleteKind,
  deleteKindRouting,
  deleteBirthdayKind,
  deleteDateRouting,
  deleteDateSendHour,
  putBirthdayKind,
  putDateRouting,
  putDateSendHour,
  getRouting,
  getWebPushKey,
  postWebPush,
  putKindRouting,
  deleteNote,
  deleteShare,
  getBirthday,
  getBirthdays,
  getDestinations,
  getKinds,
  getMe,
  patchGift,
  patchKind,
  patchSettings,
  postBirthday,
  postBulkKind,
  postDateTest,
  postDestination,
  postDestinationTest,
  postDismissCutoverNotice,
  postGift,
  postKind,
  postNtfy,
  postNtfyReset,
  postNtfyTest,
  postShare,
  putBirthday,
  putNote,
  putReminders,
  searchMembers,
  validateDestinationChecked,
  validateMembers,
} from "./api";

const HTML = { "Content-Type": "text/html; charset=utf-8" };
const JSON_CT = { "Content-Type": "application/json" };

function respond(body: string | null, status: number, headers: Record<string, string>) {
  const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status, headers }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const NOTE = { text: "hi", shared: true, author_email: "a@example.com", mine: true, updated_at: "2026-12-01T10:00:00Z" };
const SETTINGS = {
  auto_remind: false,
  default_offsets: [7, 1],
  start_tab: "auto",
  list_view: "upcoming",
  calendar_zoom: "month",
  color_scheme: "confetti",
  send_hour: 7,
  time_zone: "America/Los_Angeles",
  default_ntfy: "main",
  ntfy: false,
  destinations: 0,
  stale_destinations: 0,
};
const BIRTHDAY = {
  id: 1,
  name: "Sam Rivera",
  month: 7,
  day: 4,
  year: 1990,
  yearly: true,
  is_mine: true,
  owner_email: "a@example.com",
  reminder_offsets: [7, 1],
  kind: { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true },
  owner_kind_name: "",
  kind_source: "owner",
  send_hour: null,
};
const GIFT = { id: 3, text: "Socks", shared: false, author_email: "a@example.com", mine: true };
const DEST = { id: 4, kind: "discord", label: "Family", hint: "abc", stale: false };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("webpush destinations and codes", () => {
  const FP = "0123456789abcdef0123456789abcdef";
  const WEBPUSH = { id: 9, kind: "webpush", label: "iPhone", hint: "0123", stale: false, fingerprint: FP, expired: false };

  it("validates a list holding a webpush row", async () => {
    respond(JSON.stringify({ destinations: [DEST, WEBPUSH] }), 200, JSON_CT);
    const r = await getDestinations();
    expect(r.kind).toBe("ok");
    expect(r.kind === "ok" ? r.data.length : -1).toBe(2);
  });

  it("ignores fingerprint and expired on a discord row", async () => {
    respond(JSON.stringify({ destinations: [{ ...DEST, fingerprint: 5 }] }), 200, JSON_CT);
    expect((await getDestinations()).kind).toBe("ok");
  });

  it.each([
    ["missing fingerprint", { ...WEBPUSH, fingerprint: undefined }],
    ["short fingerprint", { ...WEBPUSH, fingerprint: "abc" }],
    ["non-string fingerprint", { ...WEBPUSH, fingerprint: 12 }],
    ["missing expired", { ...WEBPUSH, expired: undefined }],
    ["non-boolean expired", { ...WEBPUSH, expired: "no" }],
  ])("rejects a webpush row with %s", async (_n, row) => {
    respond(JSON.stringify({ destinations: [row] }), 200, JSON_CT);
    expect((await getDestinations()).kind).not.toBe("ok");
  });

  it.each([
    "invalid_subscription",
    "invalid_endpoint",
    "not_webpush",
    "webpush_disabled",
    "webpush_limit",
    "webpush_unavailable",
    "destination_changed",
  ])("maps the %s code to its own kind", async (code) => {
    respond(JSON.stringify({ error: code }), 409, JSON_CT);
    expect(await getDestinations()).toEqual({ kind: code });
  });
});

describe("api result mapping", () => {
  it("maps a network TypeError to unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    expect(await getBirthdays()).toEqual({ kind: "unavailable" });
  });

  it.each([502, 503, 504])("maps %i with an HTML body to unavailable", async (status) => {
    respond("<html>down</html>", status, HTML);
    expect(await getBirthdays()).toEqual({ kind: "unavailable" });
  });

  it("maps a 503 with a JSON body to unavailable", async () => {
    respond('{"error":"x"}', 503, JSON_CT);
    expect(await getBirthdays()).toEqual({ kind: "unavailable" });
  });

  it("maps a 200 HTML body to session_expired", async () => {
    respond("<html>login</html>", 200, HTML);
    expect(await getMe()).toEqual({ kind: "session_expired" });
  });

  it("maps a 401 HTML body to session_expired", async () => {
    respond("<html>login</html>", 401, HTML);
    expect(await getMe()).toEqual({ kind: "session_expired" });
  });

  it("maps a 403 HTML body to session_expired", async () => {
    respond("<html>denied</html>", 403, HTML);
    expect(await getBirthdays()).toEqual({ kind: "session_expired" });
  });

  it("maps an opaque redirect to session_expired", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ status: 0, ok: false, type: "opaqueredirect", headers: new Headers() }),
    );
    expect(await getMe()).toEqual({ kind: "session_expired" });
  });

  it("maps a 520 HTML body to unavailable", async () => {
    respond("<html>cf</html>", 520, HTML);
    expect(await getBirthdays()).toEqual({ kind: "unavailable" });
  });

  it("maps a 500 plain-text body to unavailable", async () => {
    respond("boom", 500, { "Content-Type": "text/plain" });
    expect(await getBirthdays()).toEqual({ kind: "unavailable" });
  });

  it("maps a 404 HTML body to generic", async () => {
    respond("<html>nf</html>", 404, HTML);
    expect(await getBirthdays()).toEqual({ kind: "generic" });
  });

  it("maps a body with no Content-Type on a 404 to generic", async () => {
    respond(null, 404, {});
    expect(await getBirthdays()).toEqual({ kind: "generic" });
  });

  it("maps a JSON 401 unauthenticated to unauthenticated", async () => {
    respond('{"error":"unauthenticated"}', 401, JSON_CT);
    expect(await getMe()).toEqual({ kind: "unauthenticated" });
  });

  it("maps any other JSON 401 or 403 to generic", async () => {
    respond('{"error":"other"}', 401, JSON_CT);
    expect(await getMe()).toEqual({ kind: "generic" });
    respond('{"error":"cross_site"}', 403, JSON_CT);
    expect(await deleteBirthday(1)).toEqual({ kind: "generic" });
  });

  it("counts application/json; charset=utf-8 as JSON", async () => {
    respond(JSON.stringify({ birthdays: [BIRTHDAY] }), 200, { "Content-Type": "application/json; charset=utf-8" });
    expect(await getBirthdays()).toEqual({ kind: "ok", data: [BIRTHDAY] });
  });

  it.each([
    [400, "invalid_name"],
    [400, "invalid_date"],
    [400, "invalid_year"],
    [409, "too_many_birthdays"],
    [409, "too_many_shares"],
    [409, "too_many_gifts"],
    [403, "not_owner"],
    [404, "not_found"],
    [400, "invalid_offsets"],
    [400, "invalid_setting"],
    [400, "empty"],
    [500, "notify_unavailable"],
    [409, "destination_stale"],
    [409, "duplicate_kind"],
    [409, "too_many_kinds"],
    [404, "kind_not_found"],
    [403, "builtin_kind_immutable"],
    [400, "invalid_kind_target"],
    [400, "too_many_ids"],
    [400, "invalid_rule"],
    [404, "destination_not_found"],
    [400, "invalid_zone"],
    [400, "invalid_hour"],
  ])("maps %i %s to its own kind", async (status, code) => {
    respond(JSON.stringify({ error: code }), status, JSON_CT);
    expect(await postBirthday({ name: "x", month: 1, day: 1, offsets: [] })).toEqual({ kind: code });
  });

  it("maps an unknown JSON error code to generic and never exposes it", async () => {
    respond('{"error":"internal"}', 500, JSON_CT);
    expect(await getBirthdays()).toEqual({ kind: "generic" });
  });

  it.each([
    [200, "generic"],
    [404, "generic"],
    [500, "unavailable"],
  ])("maps a JSON content type with a truncated body at %i to %s", async (status, kind) => {
    respond('{"birthdays":[', status, JSON_CT);
    expect(await getBirthdays()).toEqual({ kind });
  });

  it("maps a 200 body of the wrong shape to generic", async () => {
    respond('{"birthdays":"nope"}', 200, JSON_CT);
    expect(await getBirthdays()).toEqual({ kind: "generic" });
    respond('{"email":5}', 200, JSON_CT);
    expect(await getMe()).toEqual({ kind: "generic" });
    respond(JSON.stringify({ email: "a@example.com", settings: { auto_remind: "yes" } }), 200, JSON_CT);
    expect(await getMe()).toEqual({ kind: "generic" });
  });

  it("maps a 204 with an empty body to ok before the Content-Type test", async () => {
    respond(null, 204, {});
    expect(await deleteBirthday(1)).toEqual({ kind: "ok" });
  });

  it("keeps a 200 non-JSON body on a write as session_expired, and any other non-JSON 2xx as generic", async () => {
    respond("<html>login</html>", 200, HTML);
    expect(await postBirthday({ name: "x", month: 1, day: 1, offsets: [] })).toEqual({ kind: "session_expired" });
    respond("<html>odd</html>", 201, HTML);
    expect(await postBirthday({ name: "x", month: 1, day: 1, offsets: [] })).toEqual({ kind: "generic" });
  });
});

describe("test sends", () => {
  it("posts to the phone test path and returns the settings", async () => {
    const f = respond(JSON.stringify({ settings: SETTINGS }), 200, JSON_CT);
    expect(await postNtfyTest()).toEqual({ kind: "ok", data: { settings: SETTINGS } });
    expect(f.mock.calls[0]?.[0]).toBe("/api/notify/ntfy/test");
    expect((f.mock.calls[0]?.[1] as RequestInit).method).toBe("POST");
  });

  it("posts to the destination test path and returns the settings", async () => {
    const f = respond(JSON.stringify({ settings: SETTINGS }), 200, JSON_CT);
    expect(await postDestinationTest(7)).toEqual({ kind: "ok", data: { settings: SETTINGS } });
    expect(f.mock.calls[0]?.[0]).toBe("/api/notify/destinations/7/test");
    expect((f.mock.calls[0]?.[1] as RequestInit).method).toBe("POST");
  });

  it("maps a 409 destination_stale to its own kind", async () => {
    respond('{"error":"destination_stale"}', 409, JSON_CT);
    expect(await postDestinationTest(7)).toEqual({ kind: "destination_stale" });
  });
});

describe("postDateTest", () => {
  it("posts the destination id to the date test path and accepts a 204", async () => {
    const f = respond(null, 204, {});
    expect(await postDateTest(5, 9)).toEqual({ kind: "ok", data: undefined });
    expect(f.mock.calls[0]?.[0]).toBe("/api/birthdays/5/test");
    const init = f.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ destination_id: 9 }));
  });

  it.each(["destination_stale", "date_passed", "invalid_destination", "not_webpush"])(
    "maps a 409 %s to its own kind",
    async (code) => {
      respond(JSON.stringify({ error: code }), 409, JSON_CT);
      expect(await postDateTest(5, 9)).toEqual({ kind: code });
    },
  );

  it("maps a 404 not_found to its own kind", async () => {
    respond(JSON.stringify({ error: "not_found" }), 404, JSON_CT);
    expect(await postDateTest(5, 9)).toEqual({ kind: "not_found" });
  });

  it("maps a 429 rate_limited with its Retry-After", async () => {
    respond('{"error":"rate_limited"}', 429, { ...JSON_CT, "Retry-After": "30" });
    expect(await postDateTest(5, 9)).toEqual({ kind: "rate_limited", retryAfter: 30 });
  });
});

describe("api payloads", () => {
  it("returns typed payloads for OK responses", async () => {
    respond(JSON.stringify({ email: "a@example.com", settings: SETTINGS }), 200, JSON_CT);
    expect(await getMe()).toEqual({
      kind: "ok",
      data: { email: "a@example.com", settings: SETTINGS, cutover_notice: null, cutover_dropped: false },
    });
    respond(JSON.stringify(BIRTHDAY), 201, JSON_CT);
    expect(await postBirthday({ name: "Sam Rivera", month: 7, day: 4, year: 1990, offsets: [14, 7, 1] })).toEqual({
      kind: "ok",
      data: BIRTHDAY,
    });
  });

  it.each([
    ["owner", "owner"],
    ["recipient", "recipient"],
    ["both", "both"],
    ["missing", undefined],
    ["null", null],
    ["unknown string", "everyone"],
    ["non-string", 3],
  ])("maps cutover_notice %s", async (_n, raw) => {
    respond(JSON.stringify({ email: "a@example.com", settings: SETTINGS, cutover_notice: raw }), 200, JSON_CT);
    const res = await getMe();
    const known = raw === "owner" || raw === "recipient" || raw === "both";
    expect(res.kind === "ok" && res.data.cutover_notice).toBe(known ? raw : null);
  });

  it.each([
    [true, true],
    [false, false],
    [undefined, false],
    ["yes", false],
    [1, false],
  ])("maps cutover_dropped %s to %s", async (raw, want) => {
    respond(JSON.stringify({ email: "a@example.com", settings: SETTINGS, cutover_dropped: raw }), 200, JSON_CT);
    const res = await getMe();
    expect(res.kind === "ok" && res.data.cutover_dropped).toBe(want);
  });

  it("sends the dismissal as a bodiless-result POST", async () => {
    const f = respond(null, 204, {});
    expect(await postDismissCutoverNotice()).toEqual({ kind: "ok", data: undefined });
    const [path, init] = f.mock.calls[0] as [string, RequestInit];
    expect([path, init.method, init.body]).toEqual(["/api/me/cutover-notice/dismiss", "POST", "{}"]);
  });

  it("softens an unknown enum value in S to its default", async () => {
    respond(
      JSON.stringify({ email: "a@example.com", settings: { ...SETTINGS, color_scheme: "neon", list_view: "grid" } }),
      200,
      JSON_CT,
    );
    const res = await getMe();
    expect(res.kind).toBe("ok");
    if (res.kind === "ok") {
      expect(res.data.settings.color_scheme).toBe("confetti");
      expect(res.data.settings.list_view).toBe("upcoming");
    }
  });

  it("defaults a missing or invalid send_hour and time_zone", async () => {
    const rest: Record<string, unknown> = { ...SETTINGS };
    delete rest.send_hour;
    delete rest.time_zone;
    respond(JSON.stringify({ email: "a@example.com", settings: rest }), 200, JSON_CT);
    const a = await getMe();
    expect(a.kind === "ok" && [a.data.settings.send_hour, a.data.settings.time_zone]).toEqual([
      7,
      "America/Los_Angeles",
    ]);
    respond(JSON.stringify({ email: "a@example.com", settings: { ...rest, send_hour: 24, time_zone: "" } }), 200, JSON_CT);
    const b = await getMe();
    expect(b.kind === "ok" && [b.data.settings.send_hour, b.data.settings.time_zone]).toEqual([
      7,
      "America/Los_Angeles",
    ]);
    respond(JSON.stringify({ email: "a@example.com", settings: { ...rest, send_hour: 21.5 } }), 200, JSON_CT);
    const c = await getMe();
    expect(c.kind === "ok" && c.data.settings.send_hour).toBe(7);
  });

  it("defaults a missing or unknown default_ntfy to main and keeps off", async () => {
    const rest: Record<string, unknown> = { ...SETTINGS };
    delete rest.default_ntfy;
    const got: unknown[] = [];
    for (const over of [{}, { default_ntfy: "own" }, { default_ntfy: "off" }]) {
      respond(JSON.stringify({ email: "a@example.com", settings: { ...rest, ...over } }), 200, JSON_CT);
      const res = await getMe();
      got.push(res.kind === "ok" ? res.data.settings.default_ntfy : res.kind);
    }
    expect(got).toEqual(["main", "main", "off"]);
  });

  it("validates routing strictly and sends routing writes", async () => {
    const ok = { kind_rules: [{ kind_id: 1, ntfy: "own", destination_ids: [2] }], date_rules: [], setup_url: null };
    respond(JSON.stringify(ok), 200, JSON_CT);
    expect(await getRouting()).toEqual({ kind: "ok", data: ok });
    const withDate = { ...ok, date_rules: [{ birthday_id: 4, ntfy: "off", destination_ids: [] }], setup_url: "https://x.test/a" };
    respond(JSON.stringify(withDate), 200, JSON_CT);
    expect(await getRouting()).toEqual({ kind: "ok", data: withDate });
    for (const bad of [
      { ...ok, kind_rules: [{ kind_id: 1, ntfy: "all", destination_ids: [] }] },
      { ...ok, kind_rules: [{ kind_id: 1, ntfy: "own", destination_ids: null }] },
      { ...ok, kind_rules: [{ kind_id: 1, ntfy: "own", destination_ids: [1.5] }] },
      { ...ok, kind_rules: [{ kind_id: 1, ntfy: "own", destination_ids: [0] }] },
      { ...ok, date_rules: [{ birthday_id: 0, ntfy: "own", destination_ids: [] }] },
      { ...ok, setup_url: 3 },
      { kind_rules: [], setup_url: null },
    ]) {
      respond(JSON.stringify(bad), 200, JSON_CT);
      expect(await getRouting()).toEqual({ kind: "generic" });
    }
    const put = respond(JSON.stringify(ok), 200, JSON_CT);
    expect(await putKindRouting(1, { ntfy: "own", destination_ids: [2] })).toEqual({ kind: "ok", data: ok });
    const [putUrl, putInit] = put.mock.calls[0];
    expect(putUrl).toBe("/api/kinds/1/routing");
    expect(putInit.method).toBe("PUT");
    expect(JSON.parse(putInit.body)).toEqual({ ntfy: "own", destination_ids: [2] });
    const del = respond(null, 204, {});
    expect(await deleteKindRouting(3)).toEqual({ kind: "ok" });
    const [delUrl, delInit] = del.mock.calls[0];
    expect(delUrl).toBe("/api/kinds/3/routing");
    expect(delInit.method).toBe("DELETE");
    expect(delInit.body).toBe("{}");
    expect(new Headers(delInit.headers).get("Content-Type")).toBe("application/json");
  });

  it("validates the detail, with shares only for the owner", async () => {
    respond(JSON.stringify({ birthday: BIRTHDAY, shares: ["b@example.com"], gifts: [GIFT] }), 200, JSON_CT);
    expect(await getBirthday(1)).toEqual({
      kind: "ok",
      data: { birthday: BIRTHDAY, shares: ["b@example.com"], gifts: [GIFT], linked_with: [] },
    });
    respond(JSON.stringify({ birthday: { ...BIRTHDAY, is_mine: false }, gifts: [] }), 200, JSON_CT);
    const res = await getBirthday(1);
    expect(res.kind === "ok" && res.data.shares).toBeNull();
    respond(JSON.stringify({ birthday: BIRTHDAY, gifts: [{ id: "x" }] }), 200, JSON_CT);
    expect(await getBirthday(1)).toEqual({ kind: "generic" });
  });

  it("validates the other shapes", async () => {
    respond(JSON.stringify({ offsets: [1] }), 200, JSON_CT);
    expect(await putReminders(1, [1])).toEqual({ kind: "ok", data: { offsets: [1] } });
    respond(JSON.stringify({ email: "b@example.com" }), 201, JSON_CT);
    expect(await postShare(1, "b@example.com")).toEqual({ kind: "ok", data: { email: "b@example.com" } });
    respond(JSON.stringify(GIFT), 201, JSON_CT);
    expect(await postGift(1, "Socks")).toEqual({ kind: "ok", data: GIFT });
    respond(JSON.stringify(GIFT), 200, JSON_CT);
    expect(await patchGift(3, true)).toEqual({ kind: "ok", data: GIFT });
    respond(JSON.stringify(SETTINGS), 200, JSON_CT);
    expect(await patchSettings({ list_view: "month" })).toEqual({ kind: "ok", data: SETTINGS });
    respond(JSON.stringify({ destinations: [DEST] }), 200, JSON_CT);
    expect(await getDestinations()).toEqual({ kind: "ok", data: [DEST] });
    respond(JSON.stringify({ destination: DEST, signing_secret: "s", settings: SETTINGS }), 201, JSON_CT);
    expect(await postDestination({ kind: "webhook", label: "x", url: "https://example.com" })).toEqual({
      kind: "ok",
      data: { destination: DEST, signing_secret: "s", settings: SETTINGS },
    });
    respond(JSON.stringify({ destination: DEST, settings: SETTINGS }), 200, JSON_CT);
    expect(await checkDestination(4)).toEqual({ kind: "ok", data: { destination: DEST, settings: SETTINGS } });
    respond(JSON.stringify({ user_id: "u", setup_url: "https://x", password: null, settings: SETTINGS }), 200, JSON_CT);
    expect(await postNtfy()).toEqual({
      kind: "ok",
      data: { user_id: "u", setup_url: "https://x", password: null, settings: SETTINGS },
    });
    respond(JSON.stringify({ password: "p", setup_url: "https://x", settings: SETTINGS }), 200, JSON_CT);
    expect(await postNtfyReset()).toEqual({
      kind: "ok",
      data: { password: "p", setup_url: "https://x", settings: SETTINGS },
    });
  });

  it("maps DELETE 204s on shares and gifts to ok", async () => {
    respond(null, 204, {});
    expect(await deleteShare(1, "b@example.com")).toEqual({ kind: "ok" });
    respond(null, 204, {});
    expect(await deleteGift(3)).toEqual({ kind: "ok" });
  });
});

describe("web push calls", () => {
  const WP_DEST = {
    id: 9,
    kind: "webpush",
    label: "Chrome on Android",
    hint: "",
    stale: false,
    fingerprint: "3d2f8d29d0444eebbae1ab6eabf476fa",
    expired: false,
  };
  const REG = { subscription: { endpoint: "https://e.example/x", keys: { p256dh: "pk", auth: "au" } }, device: "Chrome on Android" };

  it("getWebPushKey reads each of the three states", async () => {
    respond(JSON.stringify({ state: "enabled", public_key: "KEY" }), 200, JSON_CT);
    expect(await getWebPushKey()).toEqual({ kind: "ok", data: { state: "enabled", public_key: "KEY" } });
    respond(JSON.stringify({ state: "disabled" }), 200, JSON_CT);
    expect(await getWebPushKey()).toEqual({ kind: "ok", data: { state: "disabled" } });
    respond(JSON.stringify({ state: "unavailable" }), 200, JSON_CT);
    expect(await getWebPushKey()).toEqual({ kind: "ok", data: { state: "unavailable" } });
  });

  it("getWebPushKey never reports enabled without a key", async () => {
    respond(JSON.stringify({ state: "enabled" }), 200, JSON_CT);
    expect(await getWebPushKey()).toEqual({ kind: "generic" });
    respond(JSON.stringify({ state: "enabled", public_key: "" }), 200, JSON_CT);
    expect(await getWebPushKey()).toEqual({ kind: "generic" });
    respond(JSON.stringify({ state: "other" }), 200, JSON_CT);
    expect(await getWebPushKey()).toEqual({ kind: "generic" });
  });

  it("getWebPushKey forwards the abort signal to fetch", async () => {
    const fetchMock = respond(JSON.stringify({ state: "disabled" }), 200, JSON_CT);
    const ctl = new AbortController();
    await getWebPushKey(ctl.signal);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/notify/webpush-key");
    expect(fetchMock.mock.calls[0][1].signal === ctl.signal).toBe(true);
  });

  it("getDestinations forwards the abort signal to fetch", async () => {
    const fetchMock = respond(JSON.stringify({ destinations: [] }), 200, JSON_CT);
    const ctl = new AbortController();
    await getDestinations(ctl.signal);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/notify/destinations");
    expect(fetchMock.mock.calls[0][1].signal === ctl.signal).toBe(true);
  });

  it("deleteDestination forwards the abort signal to fetch", async () => {
    const fetchMock = respond(JSON.stringify({ settings: SETTINGS }), 200, JSON_CT);
    const ctl = new AbortController();
    await deleteDestination(4, ctl.signal);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/notify/destinations/4");
    expect(fetchMock.mock.calls[0][1].method).toBe("DELETE");
    expect(fetchMock.mock.calls[0][1].signal === ctl.signal).toBe(true);
  });

  it("postWebPush sends the registration and omits replaces when not given", async () => {
    const fetchMock = respond(JSON.stringify({ destination: WP_DEST, settings: SETTINGS }), 201, JSON_CT);
    expect(await postWebPush(REG)).toEqual({
      kind: "ok",
      data: { destination: WP_DEST, signing_secret: null, settings: SETTINGS },
    });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/notify/webpush");
    expect(fetchMock.mock.calls[0][1].method).toBe("POST");
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.device).toBe("Chrome on Android");
    expect(body.subscription.endpoint).toBe("https://e.example/x");
    expect("replaces" in body).toBe(false);
  });

  it("postWebPush sends replaces when given", async () => {
    const fetchMock = respond(JSON.stringify({ destination: WP_DEST, settings: SETTINGS }), 200, JSON_CT);
    await postWebPush({ ...REG, replaces: 3 });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).replaces).toBe(3);
  });

  it("postWebPush maps server codes and rejects a non-webpush row", async () => {
    respond(JSON.stringify({ error: "webpush_limit" }), 409, JSON_CT);
    expect(await postWebPush(REG)).toEqual({ kind: "webpush_limit" });
    respond(JSON.stringify({ error: "not_found" }), 404, JSON_CT);
    expect(await postWebPush(REG)).toEqual({ kind: "not_found" });
    respond(JSON.stringify({ destination: DEST, settings: SETTINGS }), 201, JSON_CT);
    expect(await postWebPush(REG)).toEqual({ kind: "generic" });
  });
});

describe("per-date override calls", () => {
  const ROUTING = { kind_rules: [], date_rules: [{ birthday_id: 5, ntfy: "own", destination_ids: [2] }], setup_url: null };

  it("putDateRouting sends the rule and validates the routing view", async () => {
    const f = respond(JSON.stringify(ROUTING), 200, JSON_CT);
    expect(await putDateRouting(5, { ntfy: "own", destination_ids: [2] })).toEqual({ kind: "ok", data: ROUTING });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/birthdays/5/routing");
    expect(init.method).toBe("PUT");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual({ ntfy: "own", destination_ids: [2] });
    respond(JSON.stringify({ kind_rules: [] }), 200, JSON_CT);
    expect(await putDateRouting(5, { ntfy: "own", destination_ids: [] })).toEqual({ kind: "generic" });
  });

  it("deleteDateRouting sends an empty JSON body and maps 204 to ok", async () => {
    const f = respond(null, 204, {});
    expect(await deleteDateRouting(5)).toEqual({ kind: "ok" });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/birthdays/5/routing");
    expect(init.method).toBe("DELETE");
    expect(init.body).toBe("{}");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
  });

  it("putDateSendHour sends the hour and validates the answer", async () => {
    const f = respond(JSON.stringify({ send_hour: 9 }), 200, JSON_CT);
    expect(await putDateSendHour(5, 9)).toEqual({ kind: "ok", data: { send_hour: 9 } });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/birthdays/5/send-hour");
    expect(init.method).toBe("PUT");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual({ send_hour: 9 });
    for (const bad of [{ send_hour: 24 }, { send_hour: 1.5 }, { send_hour: "9" }, {}]) {
      respond(JSON.stringify(bad), 200, JSON_CT);
      expect(await putDateSendHour(5, 9)).toEqual({ kind: "generic" });
    }
  });

  it("deleteDateSendHour sends an empty JSON body and maps 204 to ok", async () => {
    const f = respond(null, 204, {});
    expect(await deleteDateSendHour(5)).toEqual({ kind: "ok" });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/birthdays/5/send-hour");
    expect(init.method).toBe("DELETE");
    expect(init.body).toBe("{}");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
  });

  it("putBirthdayKind unwraps the birthday and rejects a missing or invalid one", async () => {
    const f = respond(JSON.stringify({ birthday: { ...BIRTHDAY, send_hour: 9 } }), 200, JSON_CT);
    expect(await putBirthdayKind(5, 7)).toEqual({ kind: "ok", data: { ...BIRTHDAY, send_hour: 9 } });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/birthdays/5/kind");
    expect(init.method).toBe("PUT");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual({ kind_id: 7 });
    for (const bad of [{}, { birthday: { id: 1 } }, { birthday: { ...BIRTHDAY, send_hour: 24 } }]) {
      respond(JSON.stringify(bad), 200, JSON_CT);
      expect(await putBirthdayKind(5, 7)).toEqual({ kind: "generic" });
    }
  });

  it("deleteBirthdayKind sends an empty JSON body and maps 204 to ok", async () => {
    const f = respond(null, 204, {});
    expect(await deleteBirthdayKind(5)).toEqual({ kind: "ok" });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/birthdays/5/kind");
    expect(init.method).toBe("DELETE");
    expect(init.body).toBe("{}");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
  });
});

describe("send_hour on dates", () => {
  const load = async (b: unknown) => {
    respond(JSON.stringify({ birthday: b, gifts: [] }), 200, JSON_CT);
    return getBirthday(1);
  };

  it("keeps null, 0 and 23", async () => {
    for (const h of [null, 0, 23]) {
      const r = await load({ ...BIRTHDAY, send_hour: h });
      expect(r.kind === "ok" && r.data.birthday.send_hour).toBe(h);
    }
  });

  it("fails as generic when missing, out of range, fractional or a string", async () => {
    const { send_hour: _h, ...missing } = BIRTHDAY;
    for (const b of [missing, { ...BIRTHDAY, send_hour: 24 }, { ...BIRTHDAY, send_hour: 1.5 }, { ...BIRTHDAY, send_hour: "7" }]) {
      expect(await load(b)).toEqual({ kind: "generic" });
    }
  });
});

describe("date and kind guards", () => {
  const list = async (b: unknown) => {
    respond(JSON.stringify({ birthdays: [b] }), 200, JSON_CT);
    return getBirthdays();
  };

  it("rejects a missing kind, a missing yearly and a tint of 6", async () => {
    const { kind: _kind, ...noKind } = BIRTHDAY;
    const { yearly: _yearly, ...noYearly } = BIRTHDAY;
    expect(await list(noKind)).toEqual({ kind: "generic" });
    expect(await list(noYearly)).toEqual({ kind: "generic" });
    expect(await list({ ...BIRTHDAY, kind: { ...BIRTHDAY.kind, tint: 6 } })).toEqual({ kind: "generic" });
    expect(await list({ ...BIRTHDAY, kind: { ...BIRTHDAY.kind, tint: 1.5 } })).toEqual({ kind: "generic" });
  });

  it("rejects a tint below 0 or not a number, and a kind with no gift_ideas", async () => {
    const { gift_ideas: _gift, ...noGift } = BIRTHDAY.kind;
    expect(await list({ ...BIRTHDAY, kind: { ...BIRTHDAY.kind, tint: -1 } })).toEqual({ kind: "generic" });
    expect(await list({ ...BIRTHDAY, kind: { ...BIRTHDAY.kind, tint: "x" } })).toEqual({ kind: "generic" });
    expect(await list({ ...BIRTHDAY, kind: noGift })).toEqual({ kind: "generic" });
  });

  it("rejects a one-off with no year", async () => {
    expect(await list({ ...BIRTHDAY, yearly: false, year: null })).toEqual({ kind: "generic" });
    expect((await list({ ...BIRTHDAY, yearly: false, year: 2026 })).kind).toBe("ok");
  });

  it("normalises an unknown kind_source to default and keeps the date", async () => {
    const res = await list({ ...BIRTHDAY, kind_source: "mystery" });
    expect(res.kind).toBe("ok");
    if (res.kind === "ok") {
      expect(res.data[0]?.kind_source).toBe("default");
    }
  });

  it("rejects a non-array notes key on a detail response", async () => {
    respond(JSON.stringify({ birthday: BIRTHDAY, gifts: [], notes: "x" }), 200, JSON_CT);
    expect(await getBirthday(1)).toEqual({ kind: "generic" });
  });

  it("keeps notes undefined when absent, [] when empty, and rejects an element missing mine", async () => {
    respond(JSON.stringify({ birthday: BIRTHDAY, gifts: [] }), 200, JSON_CT);
    const absent = await getBirthday(1);
    expect(absent.kind).toBe("ok");
    if (absent.kind === "ok") {
      expect("notes" in absent.data).toBe(false);
    }
    respond(JSON.stringify({ birthday: BIRTHDAY, gifts: [], notes: [] }), 200, JSON_CT);
    const empty = await getBirthday(1);
    expect(empty.kind).toBe("ok");
    if (empty.kind === "ok") {
      expect(empty.data.notes?.length).toBe(0);
    }
    const { mine: _mine, ...noMine } = NOTE;
    respond(JSON.stringify({ birthday: BIRTHDAY, gifts: [], notes: [noMine] }), 200, JSON_CT);
    expect(await getBirthday(1)).toEqual({ kind: "generic" });
    respond(JSON.stringify({ birthday: BIRTHDAY, gifts: [], notes: [NOTE] }), 200, JSON_CT);
    const one = await getBirthday(1);
    expect(one.kind === "ok" && one.data.notes?.length === 1).toBe(true);
  });

  it("getKinds parses a kinds list and rejects malformed shapes", async () => {
    const k = { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true, date_count: 2 };
    const f = respond(JSON.stringify({ kinds: [k] }), 200, JSON_CT);
    expect(await getKinds()).toEqual({ kind: "ok", data: [k] });
    expect(f.mock.calls[0]?.[0]).toBe("/api/kinds");
    respond(JSON.stringify({ kinds: "nope" }), 200, JSON_CT);
    expect(await getKinds()).toEqual({ kind: "generic" });
    respond(JSON.stringify({ kinds: [{ ...k, date_count: "2" }] }), 200, JSON_CT);
    expect(await getKinds()).toEqual({ kind: "generic" });
    respond(JSON.stringify({ kinds: [{ ...k, tint: 9 }] }), 200, JSON_CT);
    expect(await getKinds()).toEqual({ kind: "generic" });
  });
});

describe("kind and note calls", () => {
  const KIND = { id: 10, name: "Renewal", built_in: false, tint: 3, gift_ideas: true, notes: true, date_count: 0 };

  function sent(f: ReturnType<typeof respond>) {
    const call = f.mock.calls[0] as [string, RequestInit];
    const headers = call[1].headers as Record<string, string>;
    return { path: call[0], method: call[1].method, ct: headers["Content-Type"], body: call[1].body };
  }

  it("postKind POSTs name and tint and returns the kind with its count", async () => {
    const f = respond(JSON.stringify(KIND), 201, JSON_CT);
    expect(await postKind({ name: "Renewal", tint: 3 })).toEqual({ kind: "ok", data: KIND });
    expect(sent(f)).toEqual({
      path: "/api/kinds",
      method: "POST",
      ct: "application/json",
      body: '{"name":"Renewal","tint":3}',
    });
  });

  it("postKind and patchKind reject a body with no date_count", async () => {
    const { date_count: _c, ...bare } = KIND;
    respond(JSON.stringify(bare), 201, JSON_CT);
    expect(await postKind({ name: "Renewal", tint: 3 })).toEqual({ kind: "generic" });
    respond(JSON.stringify(bare), 200, JSON_CT);
    expect(await patchKind(10, { notes: false })).toEqual({ kind: "generic" });
  });

  it.each([
    [{ gift_ideas: false }, '{"gift_ideas":false}'],
    [{ notes: false }, '{"notes":false}'],
    [{ name: "Trips", tint: 2 }, '{"name":"Trips","tint":2}'],
  ] as const)("patchKind sends %j", async (patch, json) => {
    const f = respond(JSON.stringify(KIND), 200, JSON_CT);
    expect(await patchKind(10, patch)).toEqual({ kind: "ok", data: KIND });
    expect(sent(f)).toEqual({ path: "/api/kinds/10", method: "PATCH", ct: "application/json", body: json });
  });

  it("deleteKind sends {} or the target, resolves on 204 and surfaces a code", async () => {
    let f = respond(null, 204, {});
    expect(await deleteKind(10)).toEqual({ kind: "ok" });
    expect(sent(f)).toEqual({ path: "/api/kinds/10", method: "DELETE", ct: "application/json", body: "{}" });
    f = respond(null, 204, {});
    await deleteKind(10, 1);
    expect(sent(f).body).toBe('{"target_kind_id":1}');
    respond(JSON.stringify({ error: "invalid_kind_target" }), 400, JSON_CT);
    expect(await deleteKind(10)).toEqual({ kind: "invalid_kind_target" });
  });

  it("putNote PUTs text and shared and returns the note; surfaces invalid_shared", async () => {
    const f = respond(JSON.stringify(NOTE), 200, JSON_CT);
    expect(await putNote(4, { text: "hi", shared: true })).toEqual({ kind: "ok", data: NOTE });
    expect(sent(f)).toEqual({
      path: "/api/birthdays/4/note",
      method: "PUT",
      ct: "application/json",
      body: '{"text":"hi","shared":true}',
    });
    respond(JSON.stringify({ error: "invalid_shared" }), 400, JSON_CT);
    expect(await putNote(4, { text: "hi", shared: true })).toEqual({ kind: "invalid_shared" });
  });

  it("surfaces server codes from postKind, patchKind and deleteNote, and rejects a malformed note", async () => {
    respond(JSON.stringify({ error: "duplicate_kind" }), 409, JSON_CT);
    expect(await postKind({ name: "x", tint: 0 })).toEqual({ kind: "duplicate_kind" });
    respond(JSON.stringify({ error: "too_many_kinds" }), 409, JSON_CT);
    expect(await postKind({ name: "x", tint: 0 })).toEqual({ kind: "too_many_kinds" });
    respond(JSON.stringify({ error: "builtin_kind_immutable" }), 400, JSON_CT);
    expect(await patchKind(1, { name: "x", tint: 0 })).toEqual({ kind: "builtin_kind_immutable" });
    respond(JSON.stringify({ error: "not_found" }), 404, JSON_CT);
    expect(await deleteNote(4)).toEqual({ kind: "not_found" });
    const { updated_at: _u, ...bare } = NOTE;
    respond(JSON.stringify(bare), 200, JSON_CT);
    expect(await putNote(4, { text: "hi", shared: true })).toEqual({ kind: "generic" });
    respond(JSON.stringify({ ...NOTE, shared: "yes" }), 200, JSON_CT);
    expect(await putNote(4, { text: "hi", shared: true })).toEqual({ kind: "generic" });
  });

  it("deleteNote DELETEs with {} and resolves on 204", async () => {
    const f = respond(null, 204, {});
    expect(await deleteNote(4)).toEqual({ kind: "ok" });
    expect(sent(f)).toEqual({ path: "/api/birthdays/4/note", method: "DELETE", ct: "application/json", body: "{}" });
  });
});

describe("validateDestinationChecked", () => {
  const dest = { id: 6, kind: "webhook", label: "old-server", hint: "Webhook ending …x9Z", stale: true };
  const settingsBody = {
    auto_remind: false,
    default_offsets: [7, 1],
    start_tab: "auto",
    list_view: "upcoming",
    calendar_zoom: "month",
    color_scheme: "confetti",
    send_hour: 7,
    time_zone: "America/Los_Angeles",
    default_ntfy: "main",
    ntfy: false,
    destinations: 0,
    stale_destinations: 0,
  };

  it("accepts gone: true and returns it", () => {
    const out = validateDestinationChecked({ destination: dest, gone: true, settings: settingsBody });
    expect(out).not.toBeNull();
    expect(out?.gone).toBe(true);
  });

  it("leaves the gone key absent on a normal body and on gone: false", () => {
    const normal = validateDestinationChecked({ destination: dest, settings: settingsBody });
    expect(normal).not.toBeNull();
    expect(normal).not.toHaveProperty("gone");
    expect(validateDestinationChecked({ destination: dest, gone: false, settings: settingsBody })).not.toHaveProperty("gone");
  });

  it("rejects a non-boolean gone", () => {
    expect(validateDestinationChecked({ destination: dest, gone: "yes", settings: settingsBody })).toBeNull();
    expect(validateDestinationChecked({ destination: dest, gone: 1, settings: settingsBody })).toBeNull();
    expect(validateDestinationChecked({ destination: dest, gone: null, settings: settingsBody })).toBeNull();
  });
});

describe("api totality", () => {
  it("maps a non-TypeError fetch rejection on a write to unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("boom")));
    expect(await postBirthday({ name: "x", month: 1, day: 1, offsets: [] })).toEqual({ kind: "unavailable" });
  });

  it("maps a truncated JSON body and a wrong-shape 2xx on a write", async () => {
    respond('{"id":', 201, JSON_CT);
    expect(await postBirthday({ name: "x", month: 1, day: 1, offsets: [] })).toEqual({ kind: "generic" });
    respond('{"id":"nope"}', 201, JSON_CT);
    expect(await postBirthday({ name: "x", month: 1, day: 1, offsets: [] })).toEqual({ kind: "generic" });
  });

  it.each([
    [401, "session_expired"],
    [520, "unavailable"],
  ])("never reads the body of a non-JSON %i", async (status, kind) => {
    const res = new Response("<html></html>", { status, headers: HTML });
    vi.spyOn(res, "json").mockRejectedValue(new Error("read the body"));
    vi.spyOn(res, "text").mockRejectedValue(new Error("read the body"));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res));
    expect(await getBirthdays()).toEqual({ kind });
  });

  it("maps default text/plain 200 and 401 responses to session_expired", async () => {
    respond("ok", 200, {});
    expect(await getBirthdays()).toEqual({ kind: "session_expired" });
    respond("no", 401, {});
    expect(await getBirthdays()).toEqual({ kind: "session_expired" });
  });
});

describe("postBulkKind", () => {
  it("maps 204 to ok and each error status to its code", async () => {
    respond(null, 204, {});
    expect(await postBulkKind([1], 2)).toEqual({ kind: "ok" });
    respond('{"error":"not_found"}', 404, JSON_CT);
    expect(await postBulkKind([1], 2)).toEqual({ kind: "not_found" });
    respond('{"error":"invalid_kind_target"}', 400, JSON_CT);
    expect(await postBulkKind([1], 3)).toEqual({ kind: "invalid_kind_target" });
    respond('{"error":"too_many_ids"}', 400, JSON_CT);
    expect(await postBulkKind([1], 2)).toEqual({ kind: "too_many_ids" });
    respond('{"error":"too_large"}', 413, JSON_CT);
    expect(await postBulkKind([1], 2)).toEqual({ kind: "generic" });
  });
});

describe("api requests", () => {
  it("sends same-origin credentials and manual redirects", async () => {
    const f = respond('{"birthdays":[]}', 200, JSON_CT);
    await getBirthdays();
    expect(f.mock.calls[0][1]).toMatchObject({ credentials: "same-origin", redirect: "manual", method: "GET" });
  });

  it("POSTs the birthday JSON with offsets", async () => {
    const f = respond(JSON.stringify(BIRTHDAY), 201, JSON_CT);
    await postBirthday({ name: "Sam", month: 7, day: 4, offsets: [14, 1] });
    const init = f.mock.calls[0][1] as RequestInit;
    expect(f.mock.calls[0][0]).toBe("/api/birthdays");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(JSON.parse(init.body as string)).toEqual({ name: "Sam", month: 7, day: 4, offsets: [14, 1] });
  });

  it("searchMembers sends a GET with the value URL-encoded and the birthday id", async () => {
    const f = respond('{"members":["a+b@x.test"]}', 200, JSON_CT);
    expect(await searchMembers(5, "a+b@x.test")).toEqual({ kind: "ok", data: ["a+b@x.test"] });
    expect(f.mock.calls[0][0]).toBe("/api/members?q=a%2Bb%40x.test&birthday=5");
    expect(f.mock.calls[0][1]).toMatchObject({ method: "GET", credentials: "same-origin", redirect: "manual" });
  });

  it("searchMembers maps a wrong-shape 200 to generic and a 429 to rate_limited", async () => {
    respond('{"members":"nope"}', 200, JSON_CT);
    expect(await searchMembers(5, "ab")).toEqual({ kind: "generic" });
    respond('{"error":"rate_limited"}', 429, JSON_CT);
    expect(await searchMembers(5, "ab")).toEqual({ kind: "rate_limited" });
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

  it("uses the right method, path and JSON body for each write", async () => {
    const cases: [() => Promise<unknown>, string, string, unknown][] = [
      [() => patchSettings({ auto_remind: true }), "PATCH", "/api/settings", { auto_remind: true }],
      [
        () => putBirthday(5, { name: "S", month: 2, day: 29, year: null }),
        "PUT",
        "/api/birthdays/5",
        { name: "S", month: 2, day: 29, year: null },
      ],
      [
        () => putBirthday(5, { name: "S", month: 2, day: 29, year: 2020, kind_id: 2, yearly: false }),
        "PUT",
        "/api/birthdays/5",
        { name: "S", month: 2, day: 29, year: 2020, kind_id: 2, yearly: false },
      ],
      [
        () => postBirthday({ name: "S", month: 2, day: 28, offsets: [1], kind_id: 2, yearly: false }),
        "POST",
        "/api/birthdays",
        { name: "S", month: 2, day: 28, offsets: [1], kind_id: 2, yearly: false },
      ],
      [() => deleteBirthday(5), "DELETE", "/api/birthdays/5", {}],
      [() => postBulkKind([3, 1, 2], 4), "POST", "/api/birthdays/kind", { ids: [3, 1, 2], kind_id: 4 }],
      [() => putReminders(5, [0]), "PUT", "/api/birthdays/5/reminders", { offsets: [0] }],
      [() => postShare(5, "b@example.com"), "POST", "/api/birthdays/5/shares", { email: "b@example.com" }],
      [() => deleteShare(5, "b@example.com"), "DELETE", "/api/birthdays/5/shares", { email: "b@example.com" }],
      [() => postGift(5, "x", true), "POST", "/api/birthdays/5/gifts", { text: "x", shared: true }],
      [() => patchGift(6, true), "PATCH", "/api/gifts/6", { shared: true }],
      [() => deleteGift(6), "DELETE", "/api/gifts/6", {}],
      [() => postNtfy(), "POST", "/api/notify/ntfy", {}],
      [() => postNtfyReset(), "POST", "/api/notify/ntfy/reset", {}],
      [() => checkDestination(7), "POST", "/api/notify/destinations/7/check", {}],
    ];
    for (const [call, method, path, body] of cases) {
      const f = respond("{}", 500, JSON_CT);
      await call();
      const init = f.mock.calls[0][1] as RequestInit;
      expect([init.method, f.mock.calls[0][0]], path).toEqual([method, path]);
      expect(JSON.parse(init.body as string), path).toEqual(body);
      expect(init.headers).toMatchObject({ "Content-Type": "application/json" });
    }
  });
});
