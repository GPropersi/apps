import { afterEach, describe, expect, it, vi } from "vitest";
import { getMe, searchMembers, validateMe, validateMembers } from "./api";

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

  it("maps a non-TypeError fetch rejection to unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("boom")));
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
    expect(await getMe()).toEqual({ kind: "generic" });
  });

  it("counts application/json; charset=utf-8 as JSON", async () => {
    respond('{"email":"a@example.com"}', 200, { "Content-Type": "application/json; charset=utf-8" });
    expect(await getMe()).toEqual({ kind: "ok", data: { email: "a@example.com" } });
  });

  it("maps invalid_text to its own result and any other 429 to generic", async () => {
    respond('{"error":"invalid_text"}', 400, JSON_CT);
    expect(await getMe()).toEqual({ kind: "invalid_text" });
    respond('{"error":"slow_down"}', 429, JSON_CT);
    expect(await getMe()).toEqual({ kind: "generic" });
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
    respond('{"email":5}', 200, JSON_CT);
    expect(await getMe()).toEqual({ kind: "generic" });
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
    expect(f.mock.calls[0][0]).toBe("/api/me");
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
