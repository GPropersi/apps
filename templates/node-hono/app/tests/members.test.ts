// Ports the go-react members_test.go names: the prefix search and record-member (which lives in the /api gate);
// fastapi-react `test_members.py`.
import { describe, expect, it } from "vitest";

import {
  MAX_MEMBER_SUGGESTIONS,
  MEMBER_SEARCH_LIMIT,
  MEMBER_SEARCH_WINDOW_S,
  normalizeMemberPrefix,
  prefixUpper,
} from "../members.js";
import { ApiHarness, BLANK, EMAIL, SPACES } from "./api_harness.js";

const DISTINCT_Q = "zqxdistinct";

function search(hn: ApiHarness, q: string, as: string = EMAIL): Promise<Response> {
  return hn.do("GET", "/api/members?q=" + q, { as });
}

async function membersOf(res: Response): Promise<string[]> {
  expect(res.status).toBe(200);
  return ((await res.json()) as { members: string[] }).members;
}

describe("members", () => {
  it("prefix upper edges", () => {
    const cases: Record<string, string> = { ab: "ac", "a~": "a\x7f", zz: "z{", a_: "a`", "a%": "a&", "a\\": "a]" };
    for (const [given, want] of Object.entries(cases)) expect(prefixUpper(given), given).toBe(want);
  });

  it.each([
    ["AB", "ab"],
    ["  Ab ", "ab"],
    ["a", null],
    ["", null],
    ["a".repeat(64), "a".repeat(64)],
    ["a".repeat(65), null],
    ["a b", null],
    ["aé", null],
    ["a\x7f", null],
    ["a~", "a~"],
    ["Kb", null], // the Kelvin sign lower-cases to ASCII k but is rejected
    ["　ab　", "ab"],
    ["\x1cab", null], // Go's TrimSpace set: U+001C is not trimmed, and it is not printable ASCII
  ])("normalize member prefix %j", (given, want) => {
    expect(normalizeMemberPrefix(given)).toBe(want);
  });

  it("search members basics", async () => {
    const hn = new ApiHarness();
    for (const m of ["ab@x.test", "abc@x.test", "a_b@x.test", "a%b@x.test", "a\\b@x.test", EMAIL, "zz@x.test"]) hn.db.members.add(m);
    const res = await search(hn, "ab");
    expect(await membersOf(res)).toEqual(["ab@x.test", "abc@x.test"]);
    expect(res.headers.get("cache-control")).toBe("no-store");
    // %, _ and \ are literal: the search is a byte range, never a LIKE pattern
    const literal: Record<string, string> = { a_: "a_b@x.test", "a%25": "a%b@x.test", "a%5C": "a\\b@x.test" };
    for (const [q, want] of Object.entries(literal)) expect(await membersOf(await search(hn, q)), q).toEqual([want]);
  });

  it("a query of percent, underscore and a backslash matches only literal prefixes", async () => {
    const hn = new ApiHarness();
    for (const m of ["%a@x.test", "_a@x.test", "\\a@x.test", "xa@x.test", "aa@x.test"]) hn.db.members.add(m);
    expect(await membersOf(await search(hn, "%25a"))).toEqual(["%a@x.test"]);
    expect(await membersOf(await search(hn, "_a"))).toEqual(["_a@x.test"]);
    expect(await membersOf(await search(hn, "%5Ca"))).toEqual(["\\a@x.test"]);
  });

  it("search members empty is array not null", async () => {
    expect((await (await search(new ApiHarness(), "nomatch")).text()).trim()).toBe('{"members":[]}');
  });

  it("search members excludes viewer case insensitively", async () => {
    const hn = new ApiHarness();
    hn.db.members.add("user@example.test");
    hn.db.members.add("usera@example.test");
    expect(await membersOf(await search(hn, "user", "User@Example.TEST"))).toEqual(["usera@example.test"]);
  });

  it("search members byte order and cap", async () => {
    const hn = new ApiHarness();
    for (const m of ["mma", "mm_", "mm\\", "mm%", "mm1", "mm2", "mm3", "mm4", "mm5", "mm6", "mm7", "mm8", "mm9", "mm0"]) {
      hn.db.members.add(m + "@x.test");
    }
    const got = await membersOf(await search(hn, "mm"));
    // byte order: % 0x25, digits 0x30-0x39; the cap of 8 cuts the rest
    expect(got).toEqual(["mm%@x.test", ...[0, 1, 2, 3, 4, 5, 6].map((d) => `mm${String(d)}@x.test`)]);
    expect(got.length).toBe(MAX_MEMBER_SUGGESTIONS);
  });

  it.each(["", "a", "a%20b", "%C3%A9%C3%A9", "a".repeat(65), "%20%20a"])("search members invalid q issues no query: %j", async (q) => {
    const hn = new ApiHarness();
    hn.db.members.add("ab@x.test");
    const res = await search(hn, q);
    expect([res.status, (await res.text()).trim()]).toEqual([200, '{"members":[]}']);
    expect(hn.db.searches).toBe(0);
  });

  it("search members uses the first q", async () => {
    const hn = new ApiHarness();
    hn.db.members.add("ab@x.test");
    hn.db.members.add("cd@x.test");
    expect(await membersOf(await hn.do("GET", "/api/members?q=ab&q=cd"))).toEqual(["ab@x.test"]);
  });

  it("search members rate limit", async () => {
    const hn = new ApiHarness();
    for (let i = 0; i < MEMBER_SEARCH_LIMIT; i += 1) {
      expect((await search(hn, i % 2 === 1 ? "x" : "ab")).status).toBe(200); // an invalid q still consumes budget
    }
    const limited = await search(hn, "ab", EMAIL.toUpperCase()); // a case variant shares the budget
    expect([limited.status, await limited.json()]).toEqual([429, { error: "rate_limited" }]);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect((await search(hn, "ab", "other@example.test")).status).toBe(200);
    hn.now += (MEMBER_SEARCH_WINDOW_S + 1) * 1000;
    expect((await search(hn, "ab")).status).toBe(200);
  });

  it.each([BLANK, SPACES])("search members blank identity %j is 401 and records nothing", async (identity) => {
    const hn = new ApiHarness();
    expect((await search(hn, "ab", identity)).status).toBe(401);
    expect(hn.db.members.size).toBe(0);
  });

  it("record member on every authenticated request", async () => {
    const hn = new ApiHarness();
    for (let i = 0; i < 5; i += 1) expect((await hn.do("GET", "/api/me", { as: "Mixed@Case.Test" })).status).toBe(200);
    expect([...hn.db.members]).toEqual(["mixed@case.test"]);
  });

  it("record member on 404 and 405 and not unauthenticated", async () => {
    const hn = new ApiHarness();
    expect((await hn.do("GET", "/api/nope")).status).toBe(404);
    expect([...hn.db.members]).toEqual([EMAIL]);
    const other = new ApiHarness();
    expect((await other.do("DELETE", "/api/items")).status).toBe(405);
    expect([...other.db.members]).toEqual([EMAIL]);
    const anon = new ApiHarness();
    expect((await anon.do("GET", "/api/nope", { as: null })).status).toBe(401);
    expect((await anon.do("DELETE", "/api/items", { as: null })).status).toBe(401);
    expect((await anon.do("GET", "/api/members?q=ab", { as: null })).status).toBe(401);
    expect(anon.db.members.size).toBe(0);
  });

  it("record member on a rate limited request", async () => {
    const hn = new ApiHarness();
    for (let i = 0; i < MEMBER_SEARCH_LIMIT; i += 1) await search(hn, "ab");
    hn.db.members.clear();
    expect((await search(hn, "ab")).status).toBe(429);
    expect([...hn.db.members]).toEqual([EMAIL]);
  });

  it("record member failure does not fail the request and logs no email", async () => {
    const hn = new ApiHarness();
    hn.db.failMembers = new Error("raw-record-error");
    expect((await hn.do("GET", "/api/me")).status).toBe(200);
    const lines = hn.logs.filter((l) => l.includes("record member failed"));
    expect(lines).toEqual(["record member failed class=Error"]);
    const all = hn.logs.join("\n");
    expect(all).not.toContain(EMAIL);
    expect(all).not.toContain("raw-record-error");
  });

  it("search members store failure", async () => {
    const hn = new ApiHarness();
    hn.db.failSearch = new Error("raw-search-error");
    const res = await search(hn, DISTINCT_Q);
    expect([res.status, await res.json()]).toEqual([500, { error: "internal" }]);
    const all = hn.logs.join("\n");
    expect(all).toContain("search members failed class=Error");
    for (const bad of [DISTINCT_Q, EMAIL, "raw-search-error"]) expect(all).not.toContain(bad);
  });

  it("search members request log omits query", async () => {
    const hn = new ApiHarness();
    hn.db.members.add(DISTINCT_Q + "@x.test");
    expect((await membersOf(await search(hn, DISTINCT_Q))).length).toBe(1);
    const all = hn.logs.join("\n");
    expect(all).toContain('request method=GET path="/api/members"');
    expect(all).not.toContain(DISTINCT_Q);
  });
});
