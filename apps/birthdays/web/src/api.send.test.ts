import { afterEach, describe, expect, it, vi } from "vitest";
import { postSend, searchRecipients } from "./api";

const JSON_CT = { "Content-Type": "application/json" };

function respond(body: string | null, status: number, headers: Record<string, string>) {
  const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status, headers }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("searchRecipients", () => {
  it("sends a GET with q URL-encoded and returns the emails", async () => {
    const f = respond(JSON.stringify({ members: ["a+b@x.test"] }), 200, JSON_CT);
    expect(await searchRecipients("a+b@x.test")).toEqual({ kind: "ok", data: ["a+b@x.test"] });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/members/recipients?q=a%2Bb%40x.test");
    expect(init.method).toBe("GET");
  });

  it("passes the abort signal to fetch", async () => {
    const f = respond(JSON.stringify({ members: [] }), 200, JSON_CT);
    const ctl = new AbortController();
    await searchRecipients("ab", ctl.signal);
    expect(f.mock.calls[0][1].signal === ctl.signal).toBe(true);
  });

  it("maps a 204 to generic, never a success", async () => {
    respond(null, 204, {});
    expect(await searchRecipients("ab")).toEqual({ kind: "generic" });
  });

  it("maps a wrong-shape 200 to generic", async () => {
    respond(JSON.stringify({ members: [1] }), 200, JSON_CT);
    expect(await searchRecipients("ab")).toEqual({ kind: "generic" });
  });

  it("keeps retryAfter on a 429", async () => {
    respond(JSON.stringify({ error: "rate_limited" }), 429, { ...JSON_CT, "Retry-After": "12" });
    expect(await searchRecipients("ab")).toEqual({ kind: "rate_limited", retryAfter: 12 });
  });

  it("maps a 404 not_found", async () => {
    respond(JSON.stringify({ error: "not_found" }), 404, JSON_CT);
    expect(await searchRecipients("ab")).toEqual({ kind: "not_found" });
  });
});

describe("postSend", () => {
  const BODY = { ids: [1, 2], email: "b@example.com", link: true };

  it("posts JSON with exactly ids, email and link", async () => {
    const f = respond(JSON.stringify({ batch_id: 9, created: 2, skipped: 0 }), 201, JSON_CT);
    await postSend(BODY);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/birthdays/send");
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual(BODY);
  });

  it("maps a 204 to generic, never a success", async () => {
    respond(null, 204, {});
    expect(await postSend(BODY)).toEqual({ kind: "generic" });
  });

  it("keeps retryAfter on a 429", async () => {
    respond(JSON.stringify({ error: "rate_limited" }), 429, { ...JSON_CT, "Retry-After": "30" });
    expect(await postSend(BODY)).toEqual({ kind: "rate_limited", retryAfter: 30 });
  });

  it("rejects a 200 that carries a batch id", async () => {
    respond(JSON.stringify({ batch_id: 9, created: 0, skipped: 2 }), 200, JSON_CT);
    expect(await postSend(BODY)).toEqual({ kind: "generic" });
  });

  it("reads a 201 with its batch id", async () => {
    respond(JSON.stringify({ batch_id: 9, created: 2, skipped: 1 }), 201, JSON_CT);
    expect(await postSend(BODY)).toEqual({ kind: "ok", data: { batchId: 9, created: 2, skipped: 1 } });
  });

  it("reads an all-skipped 200 with no batch id", async () => {
    respond(JSON.stringify({ created: 0, skipped: 2 }), 200, JSON_CT);
    expect(await postSend(BODY)).toEqual({ kind: "ok", data: { batchId: null, created: 0, skipped: 2 } });
  });

  it.each([
    {},
    { created: 2, skipped: 0 },
    { batch_id: "9", created: 2, skipped: 0 },
    { batch_id: 9, created: "2", skipped: 0 },
    { batch_id: 9, created: 2 },
    { batch_id: 9, created: 1.5, skipped: 0 },
    { batch_id: 9, created: 2, skipped: 1.5 },
    { batch_id: 9, created: 2, skipped: "0" },
    { batch_id: 9, created: -1, skipped: 0 },
    { batch_id: 9, created: 2, skipped: -5 },
    { created: 0, skipped: -1 },
    { batch_id: 0, created: 2, skipped: 0 },
    { batch_id: -3, created: 2, skipped: 0 },
    { batch_id: null, created: 2, skipped: 0 },
    { created: 0, skipped: 0 },
    { batch_id: 9, created: 0, skipped: 2 },
  ])("maps a malformed 2xx body %j to generic", async (body) => {
    respond(JSON.stringify(body), 201, JSON_CT);
    expect(await postSend(BODY)).toEqual({ kind: "generic" });
  });

  it.each(["self_send", "not_owned", "unknown_recipient", "too_many_pending_pair", "too_many_pending"])(
    "types the %s code",
    async (code) => {
      respond(JSON.stringify({ error: code }), 400, JSON_CT);
      expect(await postSend(BODY)).toEqual({ kind: code });
    },
  );

  it("maps an unlisted code to generic", async () => {
    respond(JSON.stringify({ error: "something_new" }), 400, JSON_CT);
    expect(await postSend(BODY)).toEqual({ kind: "generic" });
  });
});
