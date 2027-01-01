import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  addToPlan,
  asChoice,
  asIdea,
  asItem,
  checkDestination,
  createChoice,
  createIdea,
  createItem,
  createTrip,
  createType,
  deleteChoice,
  deleteDestination,
  deleteIdea,
  deleteItem,
  deleteTrip,
  deleteType,
  getDestinations,
  getMe,
  getTrip,
  listTrips,
  postDestination,
  postDestinationTest,
  postNtfy,
  postNtfyReset,
  postNtfyTest,
  removeMember,
  saveSettings,
  setMark,
  setMemberRole,
  searchMembers,
  tripFieldFor,
  undoAddToPlan,
  updateChoice,
  updateIdea,
  updateItem,
  updateTrip,
  updateType,
  validateMembers,
} from "./api";
import type { IdeaInput, ItemInput } from "./api";

const HTML = { "Content-Type": "text/html; charset=utf-8" };
const JSON_CT = { "Content-Type": "application/json" };

function respond(body: string | null, status: number, headers: Record<string, string>) {
  const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status, headers }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("api result mapping", () => {
  it("maps a network TypeError to unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    expect(await getMe()).toEqual({ kind: "unavailable" });
  });

  it.each([502, 503, 504])("maps %i with an HTML body to unavailable", async (status) => {
    respond("<html>down</html>", status, HTML);
    expect(await getMe()).toEqual({ kind: "unavailable" });
  });

  it("maps a 503 with a JSON body to unavailable", async () => {
    respond('{"error":"x"}', 503, JSON_CT);
    expect(await getMe()).toEqual({ kind: "unavailable" });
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
    expect(await getMe()).toEqual({ kind: "session_expired" });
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
    expect(await getMe()).toEqual({ kind: "unavailable" });
  });

  it("maps a 500 plain-text body to unavailable", async () => {
    respond("boom", 500, { "Content-Type": "text/plain" });
    expect(await getMe()).toEqual({ kind: "unavailable" });
  });

  it("maps a 404 HTML body to generic", async () => {
    respond("<html>nf</html>", 404, HTML);
    expect(await getMe()).toEqual({ kind: "generic" });
  });

  it("maps a body with no Content-Type on a 404 to generic", async () => {
    respond(null, 404, {});
    expect(await getMe()).toEqual({ kind: "generic" });
  });

  it("maps a JSON 401 unauthenticated to unauthenticated", async () => {
    respond('{"error":"unauthenticated"}', 401, JSON_CT);
    expect(await getMe()).toEqual({ kind: "unauthenticated" });
  });

  it("maps any other JSON 401 or 403 to generic", async () => {
    respond('{"error":"other"}', 401, JSON_CT);
    expect(await getMe()).toEqual({ kind: "generic" });
    respond('{"error":"cross_site"}', 403, JSON_CT);
    expect(await postNtfyReset()).toEqual({ kind: "generic" });
  });

  it("counts application/json; charset=utf-8 as JSON", async () => {
    respond('{"email":"a@example.com"}', 200, { "Content-Type": "application/json; charset=utf-8" });
    expect(await getMe()).toEqual({ kind: "ok", data: ME_BASE });
  });

  it("maps an unknown 429 code to generic", async () => {
    respond('{"error":"slow_down"}', 429, JSON_CT);
    expect(await postNtfyReset()).toEqual({ kind: "generic" });
  });

  it("maps invalid_text to its own result", async () => {
    respond('{"error":"invalid_text"}', 400, JSON_CT);
    expect(await searchMembers("x")).toEqual({ kind: "invalid_text" });
  });

  it("maps a JSON 500 to generic and the code is not exposed", async () => {
    respond('{"error":"internal"}', 500, JSON_CT);
    expect(await getMe()).toEqual({ kind: "generic" });
  });

  it.each([
    [200, "generic"],
    [404, "generic"],
    [500, "unavailable"],
  ])("maps a JSON content type with a truncated body at %i to %s", async (status, kind) => {
    respond('{"email":', status, JSON_CT);
    expect(await getMe()).toEqual({ kind });
  });

  it("maps a 200 body of the wrong shape to generic", async () => {
    respond('{"members":"nope"}', 200, JSON_CT);
    expect(await searchMembers("ab")).toEqual({ kind: "generic" });
    respond('{"email":5}', 200, JSON_CT);
    expect(await getMe()).toEqual({ kind: "generic" });
  });

  it("returns typed payloads for OK responses", async () => {
    respond('{"email":"a@example.com"}', 200, JSON_CT);
    expect(await getMe()).toEqual({ kind: "ok", data: ME_BASE });
    respond('{"members":["a@example.com"]}', 200, JSON_CT);
    expect(await searchMembers("a")).toEqual({ kind: "ok", data: ["a@example.com"] });
  });
});

describe("api totality", () => {
  it("maps a non-TypeError fetch rejection on a POST to unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("boom")));
    expect(await postNtfyReset()).toEqual({ kind: "unavailable" });
    expect(await getMe()).toEqual({ kind: "unavailable" });
  });

  it("maps a truncated JSON body and a wrong-shape 2xx on a POST", async () => {
    respond('{"password":', 200, JSON_CT);
    expect(await postNtfyReset()).toEqual({ kind: "generic" });
    respond('{"password":5}', 200, JSON_CT);
    expect(await postNtfyReset()).toEqual({ kind: "generic" });
  });

  it.each([
    [401, "session_expired"],
    [520, "unavailable"],
  ])("never reads the body of a non-JSON %i", async (status, kind) => {
    const res = new Response("<html></html>", { status, headers: HTML });
    vi.spyOn(res, "json").mockRejectedValue(new Error("read the body"));
    vi.spyOn(res, "text").mockRejectedValue(new Error("read the body"));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res));
    expect(await getMe()).toEqual({ kind });
  });

  it("maps default text/plain 200 and 401 responses to session_expired", async () => {
    respond("ok", 200, {});
    expect(await getMe()).toEqual({ kind: "session_expired" });
    respond("no", 401, {});
    expect(await getMe()).toEqual({ kind: "session_expired" });
  });
});

describe("api requests", () => {
  it("sends same-origin credentials and manual redirects", async () => {
    const f = respond('{"email":"a@example.com"}', 200, JSON_CT);
    await getMe();
    expect(f.mock.calls[0][1]).toMatchObject({ credentials: "same-origin", redirect: "manual", method: "GET" });
  });

  it("sends Content-Type application/json and body {} on a write POST", async () => {
    const f = respond('{"phone":null}', 200, JSON_CT);
    await postNtfyTest();
    const init = f.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(init.body).toBe("{}");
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

const ME_BASE = { email: "a@example.com", notifs: false, phone: null, settings: { color_scheme: "confetti", display_name: "", send_hour: 7, time_zone: "America/Los_Angeles" } };
const P = { ntfy: true, destinations: 1, stale_destinations: 0 };
const D = { id: 7, kind: "webhook", label: "Hook", hint: "ends 123", stale: false };
// Built at runtime so no secret-shaped literal sits in the source.
const PW = ["pw", "one", "time"].join("-");
const SIG = ["sig", "one", "time"].join("-");

describe("me payload", () => {
  it("treats a missing or non-true notifs as false and drops phone", async () => {
    respond(JSON.stringify({ email: "a@example.com", phone: P }), 200, JSON_CT);
    expect(await getMe()).toEqual({ kind: "ok", data: ME_BASE });
    respond(JSON.stringify({ email: "a@example.com", notifs: "yes", phone: P }), 200, JSON_CT);
    expect(await getMe()).toEqual({ kind: "ok", data: ME_BASE });
  });

  it("accepts notifs with an optional phone", async () => {
    respond(JSON.stringify({ email: "a@example.com", notifs: true, phone: P }), 200, JSON_CT);
    expect(await getMe()).toEqual({ kind: "ok", data: { ...ME_BASE, notifs: true, phone: P } });
    respond(JSON.stringify({ email: "a@example.com", notifs: true }), 200, JSON_CT);
    expect(await getMe()).toEqual({ kind: "ok", data: { ...ME_BASE, notifs: true } });
  });

  it("reads settings.color_scheme and defaults an unknown or missing value to confetti", async () => {
    respond(JSON.stringify({ email: "a@example.com", settings: { color_scheme: "candle" } }), 200, JSON_CT);
    expect(await getMe()).toMatchObject({ data: { settings: { color_scheme: "candle" } } });
    respond(JSON.stringify({ email: "a@example.com", settings: { color_scheme: "neon" } }), 200, JSON_CT);
    expect(await getMe()).toMatchObject({ data: { settings: { color_scheme: "confetti" } } });
    respond(JSON.stringify({ email: "a@example.com", settings: 5 }), 200, JSON_CT);
    expect(await getMe()).toMatchObject({ data: { settings: { color_scheme: "confetti" } } });
  });

  it("reads settings.display_name and defaults a missing or non-string one to the empty string", async () => {
    respond(JSON.stringify({ email: "a@example.com", settings: { color_scheme: "candle", display_name: "Ann" } }), 200, JSON_CT);
    expect(await getMe()).toMatchObject({ data: { settings: { display_name: "Ann" } } });
    respond(JSON.stringify({ email: "a@example.com", settings: { color_scheme: "candle" } }), 200, JSON_CT);
    expect(await getMe()).toMatchObject({ data: { settings: { display_name: "" } } });
    respond(JSON.stringify({ email: "a@example.com", settings: { display_name: 7 } }), 200, JSON_CT);
    expect(await getMe()).toMatchObject({ data: { settings: { display_name: "" } } });
  });
});

describe("notify calls", () => {
  it("posts the setup, reset and test routes with a JSON body", async () => {
    let f = respond(JSON.stringify({ user_id: "u", setup_url: "https://x.test/", password: PW, phone: P }), 200, JSON_CT);
    expect(await postNtfy()).toEqual({ kind: "ok", data: { setup_url: "https://x.test/", password: PW, phone: P } });
    expect(f.mock.calls[0][0]).toBe("/api/notify/ntfy");
    f = respond(JSON.stringify({ setup_url: "https://x.test/", password: PW, phone: P }), 200, JSON_CT);
    expect(await postNtfyReset()).toEqual({ kind: "ok", data: { setup_url: "https://x.test/", password: PW, phone: P } });
    expect(f.mock.calls[0][0]).toBe("/api/notify/ntfy/reset");
    f = respond(JSON.stringify({ phone: P }), 200, JSON_CT);
    expect(await postNtfyTest()).toEqual({ kind: "ok", data: { phone: P } });
    expect(f.mock.calls[0][0]).toBe("/api/notify/ntfy/test");
    expect(f.mock.calls[0][1]).toMatchObject({ method: "POST", body: "{}" });
  });

  it("maps a repeat setup call with password null", async () => {
    respond(JSON.stringify({ user_id: "u", setup_url: "https://x.test/", password: null, phone: P }), 200, JSON_CT);
    expect(await postNtfy()).toMatchObject({ kind: "ok", data: { password: null } });
  });

  it("lists, creates, checks and tests destinations", async () => {
    let f = respond(JSON.stringify({ destinations: [D] }), 200, JSON_CT);
    expect(await getDestinations()).toEqual({ kind: "ok", data: [D] });
    expect(f.mock.calls[0][0]).toBe("/api/notify/destinations");
    f = respond(JSON.stringify({ destination: D, phone: P, signing_secret: SIG }), 201, JSON_CT);
    expect(await postDestination({ kind: "webhook", label: "Hook", url: "https://h.test/x" })).toEqual({
      kind: "ok",
      data: { destination: D, phone: P, signing_secret: SIG },
    });
    expect(JSON.parse((f.mock.calls[0][1] as RequestInit).body as string)).toEqual({
      kind: "webhook",
      label: "Hook",
      url: "https://h.test/x",
    });
    respond(JSON.stringify({ destination: D, phone: P }), 201, JSON_CT);
    expect(await postDestination({ kind: "discord", label: "D", url: "https://h.test/x" })).toMatchObject({
      data: { signing_secret: null },
    });
    f = respond(JSON.stringify({ destination: D, phone: P }), 200, JSON_CT);
    expect(await checkDestination(7)).toEqual({ kind: "ok", data: { destination: D, phone: P } });
    expect(f.mock.calls[0][0]).toBe("/api/notify/destinations/7/check");
    f = respond(JSON.stringify({ phone: P }), 200, JSON_CT);
    expect(await postDestinationTest(7)).toEqual({ kind: "ok", data: { phone: P } });
    expect(f.mock.calls[0][0]).toBe("/api/notify/destinations/7/test");
  });

  it("sends Content-Type application/json and body {} on the destination DELETE", async () => {
    const f = respond(JSON.stringify({ phone: P }), 200, JSON_CT);
    expect(await deleteDestination(7)).toEqual({ kind: "ok", data: { phone: P } });
    expect(f.mock.calls[0][0]).toBe("/api/notify/destinations/7");
    const init = f.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("DELETE");
    expect(init.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(init.body).toBe("{}");
  });

  it.each([
    [429, "rate_limited"],
    [409, "ntfy_not_set_up"],
    [500, "notify_unavailable"],
    [409, "destination_stale"],
    [404, "not_found"],
    [409, "too_many_destinations"],
    [400, "invalid_label"],
    [400, "invalid_url"],
    [400, "url_not_public"],
  ])("maps %i %s to its own kind", async (status, code) => {
    respond(JSON.stringify({ error: code }), status, JSON_CT);
    expect(await postDestinationTest(1)).toEqual({ kind: code });
  });

  it("maps an unknown error code to generic", async () => {
    respond('{"error":"nope"}', 400, JSON_CT);
    expect(await postNtfy()).toEqual({ kind: "generic" });
  });
});

describe("check response gone flag", () => {
  it("returns gone: true, leaves the key absent otherwise and rejects a non-boolean", async () => {
    respond(JSON.stringify({ destination: D, gone: true }), 200, JSON_CT);
    expect(await checkDestination(7)).toEqual({ kind: "ok", data: { destination: D, phone: null, gone: true } });
    respond(JSON.stringify({ destination: D, gone: false }), 200, JSON_CT);
    const res = await checkDestination(7);
    expect(res).toEqual({ kind: "ok", data: { destination: D, phone: null } });
    expect(res.kind === "ok" && "gone" in res.data).toBe(false);
    respond(JSON.stringify({ destination: D, gone: "yes" }), 200, JSON_CT);
    expect((await checkDestination(7)).kind).not.toBe("ok");
  });
});

describe("write responses without phone", () => {
  it("never throws and still returns one-time secrets", async () => {
    respond(JSON.stringify({ setup_url: "https://x.test/", password: PW }), 200, JSON_CT);
    expect(await postNtfy()).toEqual({ kind: "ok", data: { setup_url: "https://x.test/", password: PW, phone: null } });
    respond(JSON.stringify({ setup_url: "https://x.test/", password: PW }), 200, JSON_CT);
    expect(await postNtfyReset()).toEqual({
      kind: "ok",
      data: { setup_url: "https://x.test/", password: PW, phone: null },
    });
    respond("{}", 200, JSON_CT);
    expect(await postNtfyTest()).toEqual({ kind: "ok", data: { phone: null } });
    respond(JSON.stringify({ destination: D, signing_secret: SIG }), 201, JSON_CT);
    expect(await postDestination({ kind: "webhook", label: "Hook", url: "https://h.test/x" })).toEqual({
      kind: "ok",
      data: { destination: D, signing_secret: SIG, phone: null },
    });
    respond(JSON.stringify({ destination: D }), 200, JSON_CT);
    expect(await checkDestination(7)).toEqual({ kind: "ok", data: { destination: D, phone: null } });
    respond("{}", 200, JSON_CT);
    expect(await postDestinationTest(7)).toEqual({ kind: "ok", data: { phone: null } });
    respond("{}", 200, JSON_CT);
    expect(await deleteDestination(7)).toEqual({ kind: "ok", data: { phone: null } });
  });
});

const T = {
  id: 3,
  name: "Lisbon",
  start_date: "2027-03-01",
  end_date: "2027-03-08",
  time_zone: "Europe/Lisbon",
  status: "active",
  version: 2,
  role: "owner",
  updated_at: "2026-12-27T10:00:00Z",
};
const INPUT = { name: "Lisbon", start_date: "2027-03-01", end_date: "2027-03-08", time_zone: "Europe/Lisbon" };

describe("trip calls", () => {
  it("lists trips", async () => {
    const f = respond(JSON.stringify({ trips: [T] }), 200, JSON_CT);
    expect(await listTrips()).toEqual({ kind: "ok", data: [T] });
    expect(f.mock.calls[0][0]).toBe("/api/trips");
  });

  it("creates a trip with POST and returns the wrapped trip", async () => {
    const f = respond(JSON.stringify({ trip: T }), 201, JSON_CT);
    expect(await createTrip(INPUT)).toEqual({ kind: "ok", data: T });
    const init = f.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual(INPUT);
  });

  it("updateTrip sends PUT with the fields and version and a JSON Content-Type", async () => {
    const f = respond(JSON.stringify({ trip: T }), 200, JSON_CT);
    expect(await updateTrip(3, INPUT, 2)).toEqual({ kind: "ok", data: T });
    expect(f.mock.calls[0][0]).toBe("/api/trips/3");
    const init = f.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("PUT");
    expect(init.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(JSON.parse(init.body as string)).toEqual({ ...INPUT, version: 2 });
  });

  it("deleteTrip sends {version} with a JSON Content-Type and a 204 resolves ok", async () => {
    const f = respond(null, 204, {});
    expect(await deleteTrip(3, 2)).toEqual({ kind: "ok", data: true });
    const init = f.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("DELETE");
    expect(init.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(init.body).toBe('{"version":2}');
  });

  it("a 204 on a route that must return a body resolves generic", async () => {
    respond(null, 204, {});
    expect(await createTrip(INPUT)).toEqual({ kind: "generic" });
    respond(null, 204, {});
    expect(await getMe()).toEqual({ kind: "generic" });
    respond(null, 204, {});
    expect(await saveSettings({ color_scheme: "candle" })).toEqual({ kind: "generic" });
  });

  it("saveSettings sends PATCH {color_scheme} and returns the bare body", async () => {
    const f = respond('{"color_scheme":"candle","send_hour":7,"time_zone":"America/Los_Angeles"}', 200, JSON_CT);
    expect(await saveSettings({ color_scheme: "candle" })).toEqual({ kind: "ok", data: { color_scheme: "candle", display_name: "", send_hour: 7, time_zone: "America/Los_Angeles" } });
    expect(f.mock.calls[0][0]).toBe("/api/settings");
    const init = f.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("PATCH");
    expect(init.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(init.body).toBe('{"color_scheme":"candle"}');
  });

  it("saveSettings sends only the field it was given and reads the name back", async () => {
    const f = respond('{"color_scheme":"candle","display_name":"Ann","send_hour":7,"time_zone":"America/Los_Angeles"}', 200, JSON_CT);
    expect(await saveSettings({ display_name: "Ann" })).toEqual({
      kind: "ok",
      data: { color_scheme: "candle", display_name: "Ann", send_hour: 7, time_zone: "America/Los_Angeles" },
    });
    expect((f.mock.calls[0][1] as RequestInit).body).toBe('{"display_name":"Ann"}');
  });

  it("saveSettings treats a missing or bad hour or zone in the answer as a failed save", async () => {
    const base = { color_scheme: "candle", send_hour: 7, time_zone: "America/Los_Angeles" };
    const bad = [
      { ...base, send_hour: undefined },
      { ...base, send_hour: 24 },
      { ...base, send_hour: 7.5 },
      { ...base, send_hour: "7" },
      { ...base, time_zone: undefined },
      { ...base, time_zone: "" },
      { ...base, time_zone: "Z".repeat(65) },
    ];
    for (const body of bad) {
      respond(JSON.stringify(body), 200, JSON_CT);
      expect(await saveSettings({ send_hour: 7 })).toEqual({ kind: "generic" });
    }
  });

  it("getMe falls back to 7 and America/Los_Angeles for a missing or bad hour or zone", async () => {
    const want = { data: { settings: { send_hour: 7, time_zone: "America/Los_Angeles" } } };
    respond(JSON.stringify({ email: "a@example.com", settings: { send_hour: 99, time_zone: "" } }), 200, JSON_CT);
    expect(await getMe()).toMatchObject(want);
    respond(JSON.stringify({ email: "a@example.com" }), 200, JSON_CT);
    expect(await getMe()).toMatchObject(want);
    respond(JSON.stringify({ email: "a@example.com", settings: { send_hour: 18, time_zone: "Asia/Tokyo" } }), 200, JSON_CT);
    expect(await getMe()).toMatchObject({ data: { settings: { send_hour: 18, time_zone: "Asia/Tokyo" } } });
  });

  it("saveSettings fails closed on an unknown scheme or an empty body", async () => {
    respond('{"color_scheme":"neon"}', 200, JSON_CT);
    expect(await saveSettings({ color_scheme: "candle" })).toEqual({ kind: "generic" });
    respond("{}", 200, JSON_CT);
    expect(await saveSettings({ color_scheme: "candle" })).toEqual({ kind: "generic" });
  });

  it("softens an unknown or missing role to viewer and keeps the trip", async () => {
    respond(JSON.stringify({ trips: [{ ...T, role: "admin" }, { ...T, id: 4, role: undefined }, { ...T, id: 5, role: "editor" }] }), 200, JSON_CT);
    const res = await listTrips();
    expect(res.kind === "ok" ? res.data.map((t) => t.role).join(",") : "").toBe("viewer,viewer,editor");
    respond(JSON.stringify({ trip: { ...T, role: 7 } }), 200, JSON_CT);
    expect(await createTrip(INPUT)).toMatchObject({ kind: "ok", data: { id: 3, role: "viewer" } });
  });

  it("rejects a malformed trip list", async () => {
    respond(JSON.stringify({ trips: [{ ...T, id: "x" }] }), 200, JSON_CT);
    expect(await listTrips()).toEqual({ kind: "generic" });
  });

  it.each([
    [400, "invalid_name"],
    [400, "invalid_date"],
    [400, "invalid_dates"],
    [400, "invalid_zone"],
    [409, "too_many_trips"],
    [404, "trip_not_found"],
    [400, "invalid_setting"],
    [400, "invalid_display_name"],
    [400, "invalid_hour"],
  ])("maps %i %s to its own kind", async (status, code) => {
    respond(JSON.stringify({ error: code }), status, JSON_CT);
    expect(await updateTrip(3, INPUT, 2)).toEqual({ kind: code });
  });

  it("maps invalid_text and a JSON role_denied to their own results; an HTML 403 stays session_expired and cross_site generic", async () => {
    respond('{"error":"invalid_text"}', 400, JSON_CT);
    expect(await createTrip(INPUT)).toEqual({ kind: "invalid_text" });
    respond('{"error":"role_denied"}', 403, JSON_CT);
    expect(await updateTrip(3, INPUT, 2)).toEqual({ kind: "role_denied" });
    respond('{"error":"cross_site"}', 403, JSON_CT);
    expect(await updateTrip(3, INPUT, 2)).toEqual({ kind: "generic" });
    respond("<html>edge</html>", 403, { "Content-Type": "text/html" });
    expect(await updateTrip(3, INPUT, 2)).toEqual({ kind: "session_expired" });
  });

  it("dates_strand_items keeps the named plans, and [] when the items are missing or malformed", async () => {
    const ref = { id: 9, title: "Castle", start_date: "2027-03-09", end_date: null };
    respond(JSON.stringify({ error: "dates_strand_items", items: [ref] }), 409, JSON_CT);
    expect(await updateTrip(3, INPUT, 2)).toEqual({ kind: "dates_strand_items", items: [ref], ideas: [] });
    respond(JSON.stringify({ error: "dates_strand_items" }), 409, JSON_CT);
    expect(await updateTrip(3, INPUT, 2)).toEqual({ kind: "dates_strand_items", items: [], ideas: [] });
    respond(JSON.stringify({ error: "dates_strand_items", items: "x" }), 409, JSON_CT);
    expect(await updateTrip(3, INPUT, 2)).toEqual({ kind: "dates_strand_items", items: [], ideas: [] });
    respond(JSON.stringify({ error: "dates_strand_items", items: [{ id: "x" }] }), 409, JSON_CT);
    expect(await updateTrip(3, INPUT, 2)).toEqual({ kind: "dates_strand_items", items: [], ideas: [] });
  });

  it("dates_strand_items and type_in_use parse ideas apart from items: a bad idea drops only the ideas", async () => {
    const ref = { id: 9, title: "Castle", start_date: "2027-03-09", end_date: null };
    const idea = { id: 9, title: "Fado night", day: "2027-03-04" };
    const anytime = { id: 10, title: "Boat trip", day: null };
    respond(JSON.stringify({ error: "dates_strand_items", items: [ref], ideas: [idea, anytime] }), 409, JSON_CT);
    expect(await updateTrip(3, INPUT, 2)).toEqual({ kind: "dates_strand_items", items: [ref], ideas: [idea, anytime] });
    respond(JSON.stringify({ error: "dates_strand_items", items: [ref], ideas: [idea, { id: "x" }] }), 409, JSON_CT);
    expect(await updateTrip(3, INPUT, 2)).toEqual({ kind: "dates_strand_items", items: [ref], ideas: [] });
    respond(JSON.stringify({ error: "type_in_use", items: [ref], ideas: [{ id: 1, title: "t", day: 5 }] }), 409, JSON_CT);
    expect(await deleteType(3, 4, 1)).toEqual({ kind: "type_in_use", items: [ref], ideas: [] });
    respond(JSON.stringify({ error: "type_in_use", items: [], ideas: [anytime] }), 409, JSON_CT);
    expect(await deleteType(3, 4, 1)).toEqual({ kind: "type_in_use", items: [], ideas: [anytime] });
    respond(JSON.stringify({ error: "type_in_use", items: [{ id: "x" }], ideas: [idea] }), 409, JSON_CT);
    expect(await deleteType(3, 4, 1)).toEqual({ kind: "type_in_use", items: [], ideas: [idea] });
  });
});

const VIEW_CT = { "Content-Type": "application/json; trips=trip-view" };
const ITEM = {
  id: 11,
  type: "activity",
  custom_type_id: null,
  title: "Castle",
  start_date: "2027-03-02",
  start_time: "10:00",
  slot: null,
  time_zone: "Europe/Lisbon",
  end_date: null,
  end_time: "12:00",
  end_time_zone: null,
  confirmation_number: "",
  address: "",
  link: "",
  cost: "",
  notes: "",
  version: 1,
  updated_at: "2026-12-27T10:00:00Z",
};
const CTYPE = { id: 4, name: "Spa", icon: "sparkle", tint: 3, version: 1, updated_at: "2026-12-27T10:00:00Z" };
const MEMBERS = [
  { email: "owner@example.com", name: "owner", role: "owner" },
  { email: "ana@example.com", name: "Ana", role: "editor" },
];
const VIEW = { trip: T, items: [ITEM], types: [CTYPE], members: MEMBERS, ideas: [] };

describe("members", () => {
  it("getTrip validates members, maps an unknown role to viewer and treats an absent list as empty", async () => {
    respond(JSON.stringify({ ...VIEW, members: [...MEMBERS, { email: "x@example.com", name: "x", role: "boss" }] }), 200, VIEW_CT);
    expect(await getTrip(3)).toMatchObject({ kind: "ok", data: { members: [...MEMBERS, { email: "x@example.com", name: "x", role: "viewer" }] } });
    respond(JSON.stringify({ trip: T, items: [], types: [] }), 200, VIEW_CT);
    expect(await getTrip(3)).toMatchObject({ kind: "ok", data: { members: [] } });
    respond(JSON.stringify({ ...VIEW, members: [{ email: 5, name: "x", role: "viewer" }] }), 200, VIEW_CT);
    expect(await getTrip(3)).toEqual({ kind: "generic" });
    // A member without a non-empty name is malformed.
    respond(JSON.stringify({ ...VIEW, members: [{ email: "x@example.com", role: "viewer" }] }), 200, VIEW_CT);
    expect(await getTrip(3)).toEqual({ kind: "generic" });
    respond(JSON.stringify({ ...VIEW, members: [{ email: "x@example.com", name: "", role: "viewer" }] }), 200, VIEW_CT);
    expect(await getTrip(3)).toEqual({ kind: "generic" });
    respond(JSON.stringify({ ...VIEW, members: "no" }), 200, VIEW_CT);
    expect(await getTrip(3)).toEqual({ kind: "generic" });
  });

  it("addMember, setMemberRole and removeMember send JSON and return the list", async () => {
    const f = respond(JSON.stringify({ members: MEMBERS }), 201, JSON_CT);
    expect(await addMember(3, { email: "ana@example.com", role: "editor" })).toEqual({ kind: "ok", data: MEMBERS });
    expect([f.mock.calls[0][0], f.mock.calls[0][1].method, f.mock.calls[0][1].body]).toEqual([
      "/api/trips/3/members",
      "POST",
      '{"email":"ana@example.com","role":"editor"}',
    ]);
    const g = respond(JSON.stringify({ members: MEMBERS }), 200, JSON_CT);
    expect((await setMemberRole(3, { email: "ana@example.com", role: "viewer" })).kind).toBe("ok");
    expect(g.mock.calls[0][1].method).toBe("PUT");
    const h = respond(JSON.stringify({ members: MEMBERS }), 200, JSON_CT);
    expect((await removeMember(3, "ana@example.com")).kind).toBe("ok");
    expect([h.mock.calls[0][1].method, h.mock.calls[0][1].body]).toEqual(["DELETE", '{"email":"ana@example.com"}']);
  });

  it.each([
    ["invalid_email", 400],
    ["invalid_role", 400],
    ["self_share", 400],
    ["member_not_found", 404],
    ["already_member", 409],
    ["draft_not_shareable", 409],
    ["too_many_members", 409],
    ["owner_fixed", 409],
  ])("%s maps to its own kind", async (code, status) => {
    respond(JSON.stringify({ error: code }), status, JSON_CT);
    expect(await addMember(3, { email: "a@b.c", role: "viewer" })).toEqual({ kind: code });
  });

  it("invalid_body stays generic", async () => {
    respond('{"error":"invalid_body"}', 400, JSON_CT);
    expect(await addMember(3, { email: "a@b.c", role: "viewer" })).toEqual({ kind: "generic" });
  });
});

describe("getTrip", () => {
  it("returns the trip, items and types and calls the view route", async () => {
    const f = respond(JSON.stringify(VIEW), 200, VIEW_CT);
    expect(await getTrip(3)).toEqual({ kind: "ok", data: { ...VIEW, choices: [], marks: [], todos: [] } });
    expect(f.mock.calls[0][0]).toBe("/api/trips/3/view");
  });

  it("a 200 with bare application/json, a wrong parameter or only a charset is generic", async () => {
    for (const ct of ["application/json", "application/json; trips=other", "application/json; charset=utf-8"]) {
      respond(JSON.stringify(VIEW), 200, { "Content-Type": ct });
      expect(await getTrip(3)).toEqual({ kind: "generic" });
    }
  });

  it.each([
    "application/json;trips=trip-view",
    "application/json ; trips = trip-view",
    "Application/JSON; Trips=Trip-View",
    "application/json; trips=trip-view; charset=utf-8",
  ])("accepts the Content-Type %s", async (ct) => {
    respond(JSON.stringify(VIEW), 200, { "Content-Type": ct });
    expect((await getTrip(3)).kind).toBe("ok");
  });

  it("maps 404 trip_not_found, a 403 HTML page and a fetch throw", async () => {
    respond('{"error":"trip_not_found"}', 404, JSON_CT);
    expect(await getTrip(3)).toEqual({ kind: "trip_not_found" });
    respond("<html></html>", 403, HTML);
    expect(await getTrip(3)).toEqual({ kind: "session_expired" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("down")));
    expect(await getTrip(3)).toEqual({ kind: "unavailable" });
  });

  it("ignores unknown extra sections and an item whose custom type is missing", async () => {
    const orphan = { ...ITEM, id: 12, type: "custom", custom_type_id: 99 };
    respond(JSON.stringify({ ...VIEW, items: [orphan], later: { x: 1 } }), 200, VIEW_CT);
    expect(await getTrip(3)).toMatchObject({ kind: "ok", data: { items: [{ id: 12, custom_type_id: 99 }] } });
  });

  it("fails closed on a bad item type, a tint outside 0..5 or a malformed time", async () => {
    for (const bad of [
      { ...VIEW, items: [{ ...ITEM, type: "flying" }] },
      { ...VIEW, types: [{ ...CTYPE, tint: 6 }] },
      { ...VIEW, items: [{ ...ITEM, start_time: "25:99" }] },
    ]) {
      respond(JSON.stringify(bad), 200, VIEW_CT);
      expect(await getTrip(3)).toEqual({ kind: "generic" });
    }
  });
});

describe("tripFieldFor", () => {
  const ok = { start_date: "2027-03-01", end_date: "2027-03-08" };

  it("maps name and zone codes to their fields", () => {
    expect(tripFieldFor("invalid_name", ok)).toBe("name");
    expect(tripFieldFor("invalid_zone", ok)).toBe("zone");
  });

  it("puts invalid_date on the first bad date input, start first", () => {
    expect(tripFieldFor("invalid_date", { start_date: "", end_date: "2027-03-08" })).toBe("start");
    expect(tripFieldFor("invalid_date", { start_date: "1800-01-01", end_date: "2027-03-08" })).toBe("start");
    expect(tripFieldFor("invalid_date", { start_date: "2027-3-1", end_date: "2027-03-08" })).toBe("start");
    expect(tripFieldFor("invalid_date", { start_date: "2027-03-01", end_date: "2300-01-01" })).toBe("end");
    expect(tripFieldFor("invalid_date", ok)).toBe("end");
  });

  it.each([
    ["1900-01-01", "end"],
    ["2200-12-31", "end"],
    ["1899-12-31", "start"],
    ["2201-01-01", "start"],
  ])("invalid_date with start %s lands on %s (year bounds are inclusive)", (start, field) => {
    expect(tripFieldFor("invalid_date", { start_date: start, end_date: "2027-03-08" })).toBe(field);
  });

  it("a 502 with no body is unavailable, not the 204 branch", async () => {
    respond(null, 502, {});
    expect(await deleteTrip(3, 2)).toEqual({ kind: "unavailable" });
  });

  it("puts invalid_dates on End date and other kinds on no field", () => {
    expect(tripFieldFor("invalid_dates", { start_date: "", end_date: "" })).toBe("end");
    expect(tripFieldFor("too_many_trips", ok)).toBeNull();
    expect(tripFieldFor("generic", ok)).toBeNull();
  });
});

const { id: _id, version: _v, updated_at: _u, ...ITEM_INPUT } = ITEM;
const TYPE_INPUT = { name: "Spa", icon: "sparkle", tint: 3 };

describe("item and type writes", () => {
  it("createItem POSTs the input as JSON and unwraps {item}", async () => {
    const f = respond(JSON.stringify({ item: ITEM }), 201, JSON_CT);
    expect(await createItem(3, ITEM_INPUT as ItemInput)).toEqual({ kind: "ok", data: ITEM });
    expect(f.mock.calls[0][0]).toBe("/api/trips/3/items");
    const init = f.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(JSON.parse(init.body as string)).toEqual(ITEM_INPUT);
  });

  it("updateItem PUTs the input with the version, deleteItem DELETEs {version}", async () => {
    const f = respond(JSON.stringify({ item: ITEM }), 200, JSON_CT);
    expect(await updateItem(3, 11, ITEM_INPUT as ItemInput, 5)).toEqual({ kind: "ok", data: ITEM });
    expect(f.mock.calls[0][0]).toBe("/api/trips/3/items/11");
    const put = f.mock.calls[0][1] as RequestInit;
    expect(put.method).toBe("PUT");
    expect(JSON.parse(put.body as string)).toEqual({ ...ITEM_INPUT, version: 5 });
    const g = respond(null, 204, {});
    expect(await deleteItem(3, 11, 5)).toEqual({ kind: "ok", data: true });
    expect(g.mock.calls[0][0]).toBe("/api/trips/3/items/11");
    const del = g.mock.calls[0][1] as RequestInit;
    expect(del.method).toBe("DELETE");
    expect(del.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(del.body).toBe('{"version":5}');
  });

  it("type writes use the types routes and unwrap {type}", async () => {
    const f = respond(JSON.stringify({ type: CTYPE }), 201, JSON_CT);
    expect(await createType(3, TYPE_INPUT)).toEqual({ kind: "ok", data: CTYPE });
    expect(f.mock.calls[0][0]).toBe("/api/trips/3/types");
    expect((f.mock.calls[0][1] as RequestInit).method).toBe("POST");
    const g = respond(JSON.stringify({ type: CTYPE }), 200, JSON_CT);
    expect(await updateType(3, 4, TYPE_INPUT, 2)).toEqual({ kind: "ok", data: CTYPE });
    expect(g.mock.calls[0][0]).toBe("/api/trips/3/types/4");
    expect(JSON.parse((g.mock.calls[0][1] as RequestInit).body as string)).toEqual({ ...TYPE_INPUT, version: 2 });
    const h = respond(null, 204, {});
    expect(await deleteType(3, 4, 2)).toEqual({ kind: "ok", data: true });
    expect((h.mock.calls[0][1] as RequestInit).body).toBe('{"version":2}');
  });

  it("a write whose body lacks the wrapper is generic", async () => {
    respond(JSON.stringify(ITEM), 201, JSON_CT);
    expect(await createItem(3, ITEM_INPUT as ItemInput)).toEqual({ kind: "generic" });
    respond(JSON.stringify(CTYPE), 201, JSON_CT);
    expect(await createType(3, TYPE_INPUT)).toEqual({ kind: "generic" });
  });
});

describe("version_conflict carries the newer record", () => {
  const newer = { ...ITEM, version: 2, title: "Palace" };

  it("a valid current is parsed for items, types and trips", async () => {
    respond(JSON.stringify({ error: "version_conflict", current: newer }), 409, JSON_CT);
    expect(await updateItem(3, 11, ITEM_INPUT as ItemInput, 1)).toEqual({ kind: "version_conflict", current: newer });
    respond(JSON.stringify({ error: "version_conflict", current: newer }), 409, JSON_CT);
    expect(await deleteItem(3, 11, 1)).toEqual({ kind: "version_conflict", current: newer });
    respond(JSON.stringify({ error: "version_conflict", current: { ...CTYPE, version: 2 } }), 409, JSON_CT);
    expect(await updateType(3, 4, TYPE_INPUT, 1)).toEqual({ kind: "version_conflict", current: { ...CTYPE, version: 2 } });
    respond(JSON.stringify({ error: "version_conflict", current: { ...T, version: 9 } }), 409, JSON_CT);
    expect(await updateTrip(3, INPUT, 2)).toMatchObject({ kind: "version_conflict", current: { id: 3, version: 9 } });
  });

  it("an empty, missing or invalid current is null", async () => {
    for (const body of [{ error: "version_conflict", current: {} }, { error: "version_conflict" }, { error: "version_conflict", current: "x" }]) {
      respond(JSON.stringify(body), 409, JSON_CT);
      expect(await updateItem(3, 11, ITEM_INPUT as ItemInput, 1)).toEqual({ kind: "version_conflict", current: null });
    }
  });

  it("other 409s are not mistaken for a conflict", async () => {
    for (const code of ["duplicate_type", "too_many_types", "too_many_items"]) {
      respond(JSON.stringify({ error: code }), 409, JSON_CT);
      expect(await createType(3, TYPE_INPUT)).toEqual({ kind: code });
    }
    respond(JSON.stringify({ error: "type_in_use", items: [] }), 409, JSON_CT);
    expect((await deleteType(3, 4, 1)).kind).toBe("type_in_use");
  });
});

describe("item and type failure kinds", () => {
  it("410 item_gone is its own kind on item and type routes", async () => {
    respond('{"error":"item_gone"}', 410, JSON_CT);
    expect(await updateItem(3, 11, ITEM_INPUT as ItemInput, 1)).toEqual({ kind: "item_gone" });
    respond('{"error":"item_gone"}', 410, JSON_CT);
    expect(await updateType(3, 4, TYPE_INPUT, 1)).toEqual({ kind: "item_gone" });
  });

  it("type_in_use keeps the named plans in server order, and [] when malformed", async () => {
    const a = { id: 9, title: "Castle", start_date: "2027-03-09", end_date: null };
    const b = { id: 8, title: "Spa day", start_date: "2027-03-02", end_date: "2027-03-03" };
    respond(JSON.stringify({ error: "type_in_use", items: [a, b] }), 409, JSON_CT);
    expect(await deleteType(3, 4, 1)).toEqual({ kind: "type_in_use", items: [a, b], ideas: [] });
    respond(JSON.stringify({ error: "type_in_use" }), 409, JSON_CT);
    expect(await deleteType(3, 4, 1)).toEqual({ kind: "type_in_use", items: [], ideas: [] });
    respond(JSON.stringify({ error: "type_in_use", items: [{ id: "x" }] }), 409, JSON_CT);
    expect(await deleteType(3, 4, 1)).toEqual({ kind: "type_in_use", items: [], ideas: [] });
  });

  it.each([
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
    "invalid_name",
    "invalid_date",
    "invalid_zone",
  ])("%s maps to its own kind", async (code) => {
    respond(JSON.stringify({ error: code }), 400, JSON_CT);
    expect(await createItem(3, ITEM_INPUT as ItemInput)).toEqual({ kind: code });
  });

  it("role_denied is its own kind", async () => {
    respond('{"error":"role_denied"}', 403, JSON_CT);
    expect(await createItem(3, ITEM_INPUT as ItemInput)).toEqual({ kind: "role_denied" });
  });
});

const IDEA = {
  id: 21,
  type: "food",
  custom_type_id: null,
  title: "Pasteis de nata",
  note: "",
  item_id: null,
  day: "2027-03-02",
  author_email: "ana@example.com",
  author_name: "Ana",
  can_edit: true,
  version: 1,
  updated_at: "2026-12-30T10:00:00Z",
};
const IDEA_INPUT: IdeaInput = { title: "Pasteis de nata", type: "food", custom_type_id: null, note: "", item_id: null, day: "2027-03-02" };

describe("ideas", () => {
  it("getTrip defaults an absent ideas list to [] and reads a present one", async () => {
    respond(JSON.stringify({ trip: T, items: [ITEM], types: [CTYPE], members: MEMBERS }), 200, VIEW_CT);
    expect(await getTrip(3)).toMatchObject({ kind: "ok", data: { ideas: [] } });
    respond(JSON.stringify({ ...VIEW, ideas: [IDEA] }), 200, VIEW_CT);
    expect(await getTrip(3)).toMatchObject({ kind: "ok", data: { ideas: [IDEA] } });
  });

  it.each([
    ["wrong type", { ...IDEA, type: "travel" }],
    ["bad day", { ...IDEA, day: "soon" }],
    ["item and day both set", { ...IDEA, item_id: 11 }],
    ["missing can_edit", { ...IDEA, can_edit: undefined }],
    ["bad author", { ...IDEA, author_email: 5 }],
    ["not an object", "x"],
  ])("a malformed idea (%s) fails the whole view like a malformed item", async (_n, bad) => {
    respond(JSON.stringify({ ...VIEW, ideas: [IDEA, bad] }), 200, VIEW_CT);
    expect((await getTrip(3)).kind).toBe("generic");
    respond(JSON.stringify({ ...VIEW, ideas: "x" }), 200, VIEW_CT);
    expect((await getTrip(3)).kind).toBe("generic");
  });

  it("an Anytime idea and a former member's idea validate", async () => {
    const loose = { ...IDEA, day: null, author_email: null, author_name: null };
    respond(JSON.stringify({ ...VIEW, ideas: [loose, { ...IDEA, day: null, item_id: 11 }] }), 200, VIEW_CT);
    expect(await getTrip(3)).toMatchObject({ kind: "ok", data: { ideas: [loose, { item_id: 11 }] } });
  });

  it("createIdea posts the input and returns the wrapped idea", async () => {
    const h = respond(JSON.stringify({ idea: IDEA }), 201, JSON_CT);
    expect(await createIdea(3, IDEA_INPUT)).toEqual({ kind: "ok", data: IDEA });
    expect(h.mock.calls[0][0]).toBe("/api/trips/3/ideas");
    expect((h.mock.calls[0][1] as RequestInit).method).toBe("POST");
    respond(JSON.stringify({ idea: { ...IDEA, can_edit: "yes" } }), 201, JSON_CT);
    expect((await createIdea(3, IDEA_INPUT)).kind).toBe("generic");
  });

  it("updateIdea sends the version and a conflict's current is the idea", async () => {
    const h = respond(JSON.stringify({ idea: IDEA }), 200, JSON_CT);
    expect((await updateIdea(3, 21, IDEA_INPUT, 4)).kind).toBe("ok");
    expect(h.mock.calls[0][0]).toBe("/api/trips/3/ideas/21");
    expect(JSON.parse((h.mock.calls[0][1] as RequestInit).body as string)).toEqual({ ...IDEA_INPUT, version: 4 });
    const newer = { ...IDEA, version: 5 };
    respond(JSON.stringify({ error: "version_conflict", current: newer }), 409, JSON_CT);
    const r = await updateIdea(3, 21, IDEA_INPUT, 4);
    expect(r).toEqual({ kind: "version_conflict", current: newer });
    expect(r.kind === "version_conflict" && asIdea(r.current)).toEqual(newer);
    expect(r.kind === "version_conflict" && asItem(r.current)).toBeNull();
    respond(JSON.stringify({ error: "version_conflict", current: ITEM }), 409, JSON_CT);
    expect(await updateIdea(3, 21, IDEA_INPUT, 4)).toEqual({ kind: "version_conflict", current: null });
  });

  it("deleteIdea sends the version, answers 204, and conflicts with the idea", async () => {
    const h = respond(null, 204, {});
    expect(await deleteIdea(3, 21, 2)).toEqual({ kind: "ok", data: true });
    expect((h.mock.calls[0][1] as RequestInit).method).toBe("DELETE");
    expect((h.mock.calls[0][1] as RequestInit).body).toBe('{"version":2}');
    respond('{"error":"item_gone"}', 410, JSON_CT);
    expect(await deleteIdea(3, 21, 2)).toEqual({ kind: "item_gone" });
    respond(JSON.stringify({ error: "version_conflict", current: IDEA }), 409, JSON_CT);
    expect(await deleteIdea(3, 21, 2)).toEqual({ kind: "version_conflict", current: IDEA });
  });

  it("addToPlan posts version and Anytime fields, returns the item, and a conflict gives the idea", async () => {
    const h = respond(JSON.stringify({ item: ITEM }), 201, JSON_CT);
    expect(await addToPlan(3, 21, 2, { start_date: "2027-03-03", slot: "evening" })).toEqual({ kind: "ok", data: { item: ITEM, cleared_marks: 0 } });
    expect(h.mock.calls[0][0]).toBe("/api/trips/3/ideas/21/add-to-plan");
    expect(JSON.parse((h.mock.calls[0][1] as RequestInit).body as string)).toEqual({ version: 2, start_date: "2027-03-03", slot: "evening" });
    respond(JSON.stringify({ error: "version_conflict", current: IDEA }), 409, JSON_CT);
    expect(await addToPlan(3, 21, 2, { start_date: null, slot: null })).toEqual({ kind: "version_conflict", current: IDEA });
  });

  it("undoAddToPlan posts an empty body and returns the idea", async () => {
    const h = respond(JSON.stringify({ idea: IDEA }), 200, JSON_CT);
    expect(await undoAddToPlan(3, 11)).toEqual({ kind: "ok", data: IDEA });
    expect(h.mock.calls[0][0]).toBe("/api/trips/3/items/11/undo-add-to-plan");
    expect((h.mock.calls[0][1] as RequestInit).body).toBe("{}");
  });

  it.each(["too_many_ideas", "anchor_gone", "invalid_attachment", "undo_unavailable"])("%s is its own kind", async (code) => {
    respond(JSON.stringify({ error: code }), 409, JSON_CT);
    expect(await createIdea(3, IDEA_INPUT)).toEqual({ kind: code });
    respond(JSON.stringify({ error: code }), 409, JSON_CT);
    expect(await undoAddToPlan(3, 11)).toEqual({ kind: code });
  });
});

describe("choices and marks", () => {
  const CHOICE = { id: 7, version: 2, item_ids: [11, 12] };
  const MARK = { kind: "option", id: 11, name: "Ana", mine: false };

  it("getTrip defaults absent choices and marks to [] and reads present ones", async () => {
    respond(JSON.stringify({ trip: T, items: [ITEM], types: [CTYPE], members: MEMBERS }), 200, VIEW_CT);
    expect(await getTrip(3)).toMatchObject({ kind: "ok", data: { choices: [], marks: [] } });
    respond(JSON.stringify({ ...VIEW, choices: [CHOICE], marks: [MARK] }), 200, VIEW_CT);
    expect(await getTrip(3)).toMatchObject({ kind: "ok", data: { choices: [CHOICE], marks: [MARK] } });
  });

  it("getTrip fails closed on a malformed choice or mark", async () => {
    respond(JSON.stringify({ ...VIEW, choices: [{ id: 1, version: 1, item_ids: ["x"] }] }), 200, VIEW_CT);
    expect(await getTrip(3)).toEqual({ kind: "generic" });
    respond(JSON.stringify({ ...VIEW, marks: [{ ...MARK, kind: "plan" }] }), 200, VIEW_CT);
    expect(await getTrip(3)).toEqual({ kind: "generic" });
    respond(JSON.stringify({ ...VIEW, marks: [{ ...MARK, mine: "yes" }] }), 200, VIEW_CT);
    expect(await getTrip(3)).toEqual({ kind: "generic" });
  });

  it("createChoice posts item_ids and returns the choice", async () => {
    const h = respond(JSON.stringify({ choice: CHOICE }), 201, JSON_CT);
    expect(await createChoice(3, [11, 12])).toEqual({ kind: "ok", data: CHOICE });
    expect(h.mock.calls[0][0]).toBe("/api/trips/3/choices");
    expect((h.mock.calls[0][1] as RequestInit).method).toBe("POST");
    expect(JSON.parse((h.mock.calls[0][1] as RequestInit).body as string)).toEqual({ item_ids: [11, 12] });
  });

  it("updateChoice sends the version and the full set, and a conflict gives the choice", async () => {
    const h = respond(JSON.stringify({ choice: CHOICE }), 200, JSON_CT);
    expect(await updateChoice(3, 7, [11, 12], 2)).toEqual({ kind: "ok", data: CHOICE });
    expect(h.mock.calls[0][0]).toBe("/api/trips/3/choices/7");
    expect((h.mock.calls[0][1] as RequestInit).method).toBe("PUT");
    expect(JSON.parse((h.mock.calls[0][1] as RequestInit).body as string)).toEqual({ version: 2, item_ids: [11, 12] });
    respond(JSON.stringify({ error: "version_conflict", current: CHOICE }), 409, JSON_CT);
    expect(await updateChoice(3, 7, [11, 12], 1)).toEqual({ kind: "version_conflict", current: CHOICE });
    respond('{"error":"item_gone"}', 410, JSON_CT);
    expect(await updateChoice(3, 7, [11, 12], 1)).toEqual({ kind: "item_gone" });
  });

  it("deleteChoice sends the version and answers 204", async () => {
    const h = respond(null, 204, {});
    expect(await deleteChoice(3, 7, 2)).toEqual({ kind: "ok", data: true });
    expect(h.mock.calls[0][0]).toBe("/api/trips/3/choices/7");
    expect((h.mock.calls[0][1] as RequestInit).method).toBe("DELETE");
    expect((h.mock.calls[0][1] as RequestInit).body).toBe('{"version":2}');
    respond(JSON.stringify({ error: "version_conflict", current: CHOICE }), 409, JSON_CT);
    expect(await deleteChoice(3, 7, 1)).toEqual({ kind: "version_conflict", current: CHOICE });
    respond('{"error":"item_gone"}', 410, JSON_CT);
    expect(await deleteChoice(3, 7, 1)).toEqual({ kind: "item_gone" });
  });

  it("asChoice narrows a choice conflict and rejects other records", () => {
    expect(asChoice(CHOICE)).toEqual(CHOICE);
    expect(asChoice(null)).toBe(null);
    expect(asChoice(ITEM as never)).toBe(null);
    expect(asItem(CHOICE)).toBe(null);
    expect(asIdea(CHOICE)).toBe(null);
  });

  it("setMark puts kind, id and in, and returns that target's marks", async () => {
    const h = respond(JSON.stringify({ kind: "option", id: 11, marks: [{ name: "Ana", mine: true }] }), 200, JSON_CT);
    expect(await setMark(3, "option", 11, true)).toEqual({ kind: "ok", data: { kind: "option", id: 11, marks: [{ name: "Ana", mine: true }] } });
    expect(h.mock.calls[0][0]).toBe("/api/trips/3/marks");
    expect((h.mock.calls[0][1] as RequestInit).method).toBe("PUT");
    expect(JSON.parse((h.mock.calls[0][1] as RequestInit).body as string)).toEqual({ kind: "option", id: 11, in: true });
    respond(JSON.stringify({ kind: "option", id: 11, marks: [{ name: 5 }] }), 200, JSON_CT);
    expect(await setMark(3, "option", 11, false)).toEqual({ kind: "generic" });
  });

  it("addToPlan reads cleared_marks, and an absent or bad count is 0", async () => {
    respond(JSON.stringify({ item: ITEM, cleared_marks: 3 }), 201, JSON_CT);
    expect(await addToPlan(3, 21, 2, { start_date: null, slot: null })).toEqual({ kind: "ok", data: { item: ITEM, cleared_marks: 3 } });
    respond(JSON.stringify({ item: ITEM, cleared_marks: "x" }), 201, JSON_CT);
    expect(await addToPlan(3, 21, 2, { start_date: null, slot: null })).toEqual({ kind: "ok", data: { item: ITEM, cleared_marks: 0 } });
  });

  it.each([
    ["undo_in_choice", 409],
    ["options_not_together", 409],
    ["too_few_options", 400],
    ["too_many_options", 400],
    ["not_markable", 409],
    ["invalid_options", 400],
    ["invalid_mark", 400],
  ] as const)("maps the %s code to its own kind", async (code, status) => {
    respond(JSON.stringify({ error: code }), status, JSON_CT);
    expect(await createChoice(3, [1, 2])).toEqual({ kind: code });
  });

  it("item_in_choice from an item edit carries the choice, and a malformed body still fails with it", async () => {
    respond(JSON.stringify({ error: "item_in_choice", choice: { id: 7, titles: ["Walk", "Museum"] } }), 409, JSON_CT);
    expect(await updateItem(3, 11, ITEM_INPUT as ItemInput, 1)).toEqual({
      kind: "item_in_choice",
      choice: { id: 7, titles: ["Walk", "Museum"] },
      ids: [],
    });
    respond(JSON.stringify({ error: "item_in_choice", choice: { id: 7, titles: [1] } }), 409, JSON_CT);
    expect(await updateItem(3, 11, ITEM_INPUT as ItemInput, 1)).toEqual({ kind: "item_in_choice", choice: { id: 7, titles: [] }, ids: [] });
    respond(JSON.stringify({ error: "item_in_choice", choice: "bad" }), 409, JSON_CT);
    expect(await updateItem(3, 11, ITEM_INPUT as ItemInput, 1)).toEqual({ kind: "item_in_choice", choice: null, ids: [] });
    respond(JSON.stringify({ error: "item_in_choice" }), 409, JSON_CT);
    expect(await updateItem(3, 11, ITEM_INPUT as ItemInput, 1)).toEqual({ kind: "item_in_choice", choice: null, ids: [] });
  });

  it("item_in_choice, option_gone and option_type from a choice route carry their ids; a malformed list is empty", async () => {
    respond(JSON.stringify({ error: "item_in_choice", ids: [4, 5] }), 409, JSON_CT);
    expect(await createChoice(3, [4, 5])).toEqual({ kind: "item_in_choice", choice: null, ids: [4, 5] });
    respond(JSON.stringify({ error: "option_gone", ids: [4] }), 409, JSON_CT);
    expect(await createChoice(3, [4, 5])).toEqual({ kind: "option_gone", ids: [4] });
    respond(JSON.stringify({ error: "option_type", ids: [5] }), 409, JSON_CT);
    expect(await createChoice(3, [4, 5])).toEqual({ kind: "option_type", ids: [5] });
    respond(JSON.stringify({ error: "option_type", ids: ["x", 5] }), 409, JSON_CT);
    expect(await createChoice(3, [4, 5])).toEqual({ kind: "option_type", ids: [] });
    respond(JSON.stringify({ error: "option_gone", ids: "nope" }), 409, JSON_CT);
    expect(await createChoice(3, [4, 5])).toEqual({ kind: "option_gone", ids: [] });
  });
});
