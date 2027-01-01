import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteSentBatch, getBirthdays, getIncoming, getSent, postAcceptIncoming, postDeclineIncoming } from "./api";

const HTML = { "Content-Type": "text/html; charset=utf-8" };
const JSON_CT = { "Content-Type": "application/json" };

function respond(body: string | null, status: number, headers: Record<string, string>) {
  const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status, headers }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const ITEM = { id: 7, name: "Sam", month: 7, day: 4, year: null, yearly: true, kind_name: "Birthday" };
const BATCH = { id: 3, sender_email: "a@example.com", link: true, created_at: "2026-12-01T10:00:00Z", items: [ITEM] };
const SENT = { id: 4, email: "b@example.com", link: false, created_at: "2026-12-01T10:00:00Z", count: 2 };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("incoming and sent calls", () => {
  it("getIncoming reads batches", async () => {
    const f = respond(JSON.stringify({ batches: [BATCH] }), 200, JSON_CT);
    expect(await getIncoming()).toEqual({ kind: "ok", data: [BATCH] });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/birthdays/incoming");
    expect(init.method).toBe("GET");
  });

  it("getSent reads batches", async () => {
    const f = respond(JSON.stringify({ batches: [SENT] }), 200, JSON_CT);
    expect(await getSent()).toEqual({ kind: "ok", data: [SENT] });
    expect(f.mock.calls[0][0]).toBe("/api/birthdays/sent");
  });

  it.each([
    { batches: "x" },
    { batches: [{ ...BATCH, link: "yes" }] },
    { batches: [{ ...BATCH, items: [{ ...ITEM, yearly: 1 }] }] },
    { batches: [{ ...BATCH, items: "x" }] },
    {},
  ])("getIncoming maps a malformed body to generic (%#)", async (body) => {
    respond(JSON.stringify(body), 200, JSON_CT);
    expect(await getIncoming()).toEqual({ kind: "generic" });
  });

  it.each([{ batches: [{ ...SENT, count: "2" }] }, { batches: {} }, { batches: [{ ...SENT, email: 5 }] }])(
    "getSent maps a malformed body to generic (%#)",
    async (body) => {
      respond(JSON.stringify(body), 200, JSON_CT);
      expect(await getSent()).toEqual({ kind: "generic" });
    },
  );

  it("postAcceptIncoming posts item_ids as JSON and reads the counts", async () => {
    const f = respond(JSON.stringify({ created: 2, unlinked: 1 }), 200, JSON_CT);
    expect(await postAcceptIncoming(3, [7, 8])).toEqual({ kind: "ok", data: { created: 2, unlinked: 1 } });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/birthdays/incoming/3/accept");
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"item_ids":[7,8]}');
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
  });

  it("postAcceptIncoming maps a malformed 200 to generic", async () => {
    respond(JSON.stringify({ created: "2", unlinked: 0 }), 200, JSON_CT);
    expect(await postAcceptIncoming(3, [7])).toEqual({ kind: "generic" });
  });

  it("postDeclineIncoming sends an empty JSON body and maps 204 to ok", async () => {
    const f = respond(null, 204, {});
    expect(await postDeclineIncoming(3)).toEqual({ kind: "ok" });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/birthdays/incoming/3/decline");
    expect(init.method).toBe("POST");
    expect(init.body).toBe("{}");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
  });

  it("deleteSentBatch sends an empty JSON body and maps 204 to ok", async () => {
    const f = respond(null, 204, {});
    expect(await deleteSentBatch(4)).toEqual({ kind: "ok" });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/birthdays/sent/4");
    expect(init.method).toBe("DELETE");
    expect(init.body).toBe("{}");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
  });

  it("maps a 404 batch_not_found and an HTML edge 404", async () => {
    respond('{"error":"batch_not_found"}', 404, JSON_CT);
    expect(await postDeclineIncoming(3)).toEqual({ kind: "batch_not_found" });
    respond('{"error":"gone"}', 410, JSON_CT);
    expect(await deleteSentBatch(4)).toEqual({ kind: "generic" });
    respond("<html>nf</html>", 404, HTML);
    expect(await postDeclineIncoming(3)).toEqual({ kind: "generic" });
  });
});

describe("failure extras", () => {
  it("keeps a non-negative integer room on a 409", async () => {
    respond('{"error":"too_many_birthdays","room":3}', 409, JSON_CT);
    expect(await postAcceptIncoming(3, [1])).toEqual({ kind: "too_many_birthdays", room: 3 });
    respond('{"error":"too_many_birthdays","room":0}', 409, JSON_CT);
    expect(await postAcceptIncoming(3, [1])).toEqual({ kind: "too_many_birthdays", room: 0 });
  });

  it.each(['{"error":"too_many_birthdays","room":-1}', '{"error":"too_many_birthdays","room":"3"}', '{"error":"too_many_birthdays","room":1.5}'])(
    "drops an invalid room (%s)",
    async (body) => {
      respond(body, 409, JSON_CT);
      expect(await postAcceptIncoming(3, [1])).toEqual({ kind: "too_many_birthdays" });
    },
  );

  it("reads Retry-After seconds, ignoring an HTTP-date or junk", async () => {
    respond('{"error":"rate_limited"}', 429, { ...JSON_CT, "Retry-After": "30" });
    expect(await getBirthdays()).toEqual({ kind: "rate_limited", retryAfter: 30 });
    respond('{"error":"rate_limited"}', 429, { ...JSON_CT, "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" });
    expect(await getBirthdays()).toEqual({ kind: "rate_limited" });
    respond('{"error":"rate_limited"}', 429, { ...JSON_CT, "Retry-After": "-5" });
    expect(await getBirthdays()).toEqual({ kind: "rate_limited" });
  });

  it("leaves a plain 404 with exactly its old keys", async () => {
    respond('{"error":"not_found"}', 404, JSON_CT);
    const res = await getBirthdays();
    expect(res).toEqual({ kind: "not_found" });
    expect(Object.keys(res).join(",")).toBe("kind");
  });
});
