import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteLink, putLinkedWith, validateDetail } from "./api";

const JSON_CT = { "Content-Type": "application/json" };

function respond(body: string | null, status: number, headers: Record<string, string>) {
  const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status, headers }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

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
const MEMBER = { email: "a@example.com", i_cut: false, sharing: true };

function detail(extra: Record<string, unknown>) {
  return { birthday: BIRTHDAY, shares: null, gifts: [], ...extra };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("validateDetail linked_with", () => {
  it("defaults a missing linked_with to an empty list", () => {
    const d = validateDetail(detail({}));
    expect(d === null).toBe(false);
    expect(d?.linked_with.length).toBe(0);
  });

  it("keeps a valid list and drops extra keys", () => {
    const d = validateDetail(detail({ linked_with: [{ ...MEMBER, extra: 1 }] }));
    expect(JSON.stringify(d?.linked_with)).toBe(JSON.stringify([MEMBER]));
  });

  it.each([
    "x",
    {},
    [{ i_cut: false, sharing: true }],
    [{ ...MEMBER, email: 5 }],
    [{ ...MEMBER, i_cut: "no" }],
    [{ ...MEMBER, sharing: 1 }],
    [MEMBER, null],
  ])("rejects a malformed linked_with as a whole (%#)", (bad) => {
    expect(validateDetail(detail({ linked_with: bad })) === null).toBe(true);
  });
});

describe("linked calls", () => {
  it("putLinkedWith sends the JSON body and maps 204 to ok", async () => {
    const f = respond(null, 204, {});
    expect((await putLinkedWith(5, "a@example.com", false)).kind).toBe("ok");
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/birthdays/5/linked-with");
    expect(init.method).toBe("PUT");
    expect(init.body).toBe('{"email":"a@example.com","sharing":false}');
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
  });

  it("deleteLink sends an empty JSON body and maps 204 to ok", async () => {
    const f = respond(null, 204, {});
    expect((await deleteLink(5)).kind).toBe("ok");
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/birthdays/5/link");
    expect(init.method).toBe("DELETE");
    expect(init.body).toBe("{}");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
  });

  it.each([
    { status: 404, body: '{"error":"not_found"}', kind: "not_found" },
    { status: 400, body: '{"error":"empty"}', kind: "empty" },
    { status: 413, body: '{"error":"too_large"}', kind: "generic" },
  ])("maps $status to $kind on both calls", async ({ status, body, kind }) => {
    respond(body, status, JSON_CT);
    expect((await putLinkedWith(5, "a@example.com", true)).kind).toBe(kind);
    respond(body, status, JSON_CT);
    expect((await deleteLink(5)).kind).toBe(kind);
  });
});
