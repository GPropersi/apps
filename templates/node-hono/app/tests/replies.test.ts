// adapterError / rawJsonError: the Node adapter's own failures answer JSON with the security headers.
import { RequestError } from "@hono/node-server";
import { describe, expect, it } from "vitest";

import { SECURITY_HEADERS } from "../../appplatform/headers.js";
import { adapterError, rawJsonError } from "../replies.js";

function headersMatch(res: Response): boolean {
  for (const [name, value] of SECURITY_HEADERS) {
    if (res.headers.get(name) !== value) return false;
  }
  return true;
}

describe("adapterError", () => {
  it("answers a plain Error as 500 internal with the security headers", async () => {
    const res = adapterError(new Error("x"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal" });
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(headersMatch(res)).toBe(true);
  });

  it("answers an adapter RequestError as 400 bad_request", async () => {
    const res = adapterError(new RequestError("Missing host header"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_request" });
    expect(headersMatch(res)).toBe(true);
  });
});

describe("rawJsonError", () => {
  it("carries the status, code, no-store and the security headers", async () => {
    const res = rawJsonError(418, "teapot");
    expect(res.status).toBe(418);
    expect(await res.json()).toEqual({ error: "teapot" });
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(headersMatch(res)).toBe(true);
  });
});
