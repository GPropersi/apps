// The real-path 405 and HEAD cases (go-react `TestAPIUnknownAndWrongMethod` pairs; the HEAD cases are new for Node).
import { describe, expect, it } from "vitest";

import { ApiHarness, errorCode, JSON_HEADERS } from "./api_harness.js";

const PAIRS: Array<[string, string]> = [
  ["POST", "/api/me"],
  ["PUT", "/api/me"],
  ["DELETE", "/api/me"],
  ["PUT", "/api/items"],
  ["DELETE", "/api/items"],
  ["PATCH", "/api/items"],
  ["GET", "/api/tasks"],
  ["PUT", "/api/tasks"],
  ["PATCH", "/api/tasks"],
  ["DELETE", "/api/tasks"],
  ["POST", "/api/members"],
  ["PUT", "/api/members"],
  ["DELETE", "/api/members"],
];
const HEAD_PATHS = ["/api/me", "/api/items", "/api/members"];
const ALL_PATHS = ["/api/me", "/api/items", "/api/tasks", "/api/members"];

describe("wrong methods on the real routes", () => {
  it.each(PAIRS)("%s %s is 405 method_not_allowed with identity", async (method, path) => {
    const hn = new ApiHarness();
    const res = await hn.do(method, path, { body: "{}", headers: JSON_HEADERS });
    expect([res.status, await errorCode(res)]).toEqual([405, "method_not_allowed"]);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(hn.noEffect()).toBe(true);
  });

  it.each(HEAD_PATHS)("HEAD %s is 405 with identity", async (path) => {
    const hn = new ApiHarness();
    const res = await hn.do("HEAD", path);
    expect(res.status).toBe(405);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect([...hn.db.members]).toEqual(["user@example.test"]); // an authenticated HEAD records the viewer
  });

  it("HEAD on a POST-only path is 405 too", async () => {
    expect((await new ApiHarness().do("HEAD", "/api/tasks")).status).toBe(405);
  });

  it.each(ALL_PATHS)("every method on %s is 401 without identity, HEAD included", async (path) => {
    const hn = new ApiHarness();
    for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
      const res = await hn.do(method, path, { as: null, body: "{}", headers: JSON_HEADERS });
      expect(res.status, `${method} ${path}`).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(hn.db.members.size).toBe(0);
  });
});
