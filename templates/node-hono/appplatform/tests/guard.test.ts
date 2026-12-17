import { describe, expect, it } from "vitest";
import { BODY_CAP, stateChangeRefusal } from "../guard.js";
import type { HeaderInput } from "../guard.js";
import { SECURITY_HEADERS } from "../headers.js";

const HOST = "app.example.test";
const GOOD = "https://" + HOST;

function jsonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Origin: GOOD, "Content-Type": "application/json", ...extra };
}

function js(h: HeaderInput, method = "POST") {
  return stateChangeRefusal(method, h, HOST);
}

const cs = { status: 403, code: "cross_site" };
const unsupported = { status: 415, code: "unsupported_media_type" };
const tooLarge = { status: 413, code: "too_large" };
const badRequest = { status: 400, code: "bad_request" };

describe("guard", () => {
  it("jsonGuardPassesSameOriginJson", () => {
    expect(js(jsonHeaders())).toBeNull();
    expect(js(jsonHeaders({ "Sec-Fetch-Site": "same-origin" }))).toBeNull();
  });

  it("jsonGuardNeverRefusesARequestWithoutOrigin", () => {
    expect(js({ "Content-Type": "application/json" })).toBeNull();
  });

  it("jsonGuardCrossSite", () => {
    for (const h of [
      jsonHeaders({ Origin: "https://evil.example" }),
      jsonHeaders({ Origin: "null" }),
      jsonHeaders({ Origin: GOOD + ":8443" }),
      jsonHeaders({ Origin: "https://evil." + HOST }),
      jsonHeaders({ "Sec-Fetch-Site": "cross-site" }),
    ]) {
      expect(js(h)).toEqual(cs);
    }
    // same-site is not cross-site for json mode (Go only refuses "cross-site")
    expect(js(jsonHeaders({ "Sec-Fetch-Site": "same-site" }))).toBeNull();
  });

  it.each([
    ["application/json", true],
    ["application/json; charset=utf-8", true],
    ["Application/JSON", true],
    ["text/plain", false],
    ["application/x-www-form-urlencoded", false],
    ["application/jsonx", false],
    ["multipart/form-data; boundary=x", false],
    ["application/json; charset", false],
    ["application/json;", true],
    ["application/json; a=1; a=2", false],
    ["", false],
  ])("jsonGuardMediaType %j", (contentType, ok) => {
    const r = js(jsonHeaders({ "Content-Type": contentType }));
    expect(r === null).toBe(ok);
    if (!ok) expect(r).toEqual(unsupported);
  });

  it("jsonGuardMissingContentTypeIs415", () => {
    expect(js({ Origin: GOOD })).toEqual(unsupported);
  });

  it("jsonGuardOrderIs403Then415Then413", () => {
    const big = { "Content-Length": "9999" };
    expect(js(jsonHeaders({ Origin: "https://evil.example", "Content-Type": "text/plain", ...big }))).toEqual(cs);
    expect(js(jsonHeaders({ "Content-Type": "text/plain", ...big }))).toEqual(unsupported);
    expect(js(jsonHeaders(big))).toEqual(tooLarge);
  });

  it("jsonGuardBodyCapBoundary", () => {
    expect(BODY_CAP).toBe(4096);
    expect(js(jsonHeaders({ "Content-Length": String(BODY_CAP) }))).toBeNull();
    expect(js(jsonHeaders({ "Content-Length": String(BODY_CAP + 1) }))).toEqual(tooLarge);
  });

  it("contentLengthEdgeCases", () => {
    expect(js(jsonHeaders({ "Content-Length": "9".repeat(5000) }))).toEqual(tooLarge);
    expect(js(jsonHeaders({ "Content-Length": "0004096" }))).toBeNull();
    expect(js(jsonHeaders({ "Content-Length": "0" }))).toBeNull();
    expect(js(jsonHeaders({ "Content-Length": "12x" }))).toEqual(badRequest);
    expect(js(jsonHeaders({ "Content-Length": "-1" }))).toEqual(badRequest);
    expect(js(jsonHeaders({ "Content-Length": "" }))).toEqual(badRequest);
    expect(js(jsonHeaders({ "Content-Length": "٣" }))).toEqual(badRequest); // a non-ASCII digit
  });

  it("jsonGuardRepeatedOriginAndMethods", () => {
    const base: Array<[string, string]> = [["Content-Type", "application/json"]];
    expect(js([...base, ["Origin", GOOD], ["Origin", "https://evil.example"]])).toEqual(cs);
    expect(js([...base, ["Origin", GOOD], ["Origin", GOOD]])).toBeNull();
    for (const method of ["PUT", "DELETE", "PATCH", "FROBNICATE"]) {
      expect(js(jsonHeaders({ Origin: "null" }), method), method).toEqual(cs);
    }
    for (const method of ["GET", "HEAD", "OPTIONS", "get"]) {
      expect(js(jsonHeaders({ Origin: "null" }), method), method).toBeNull();
    }
  });

  it("jsonGuardAcceptsAHeadersObject", () => {
    const h = new Headers({ Origin: GOOD, "Content-Type": "application/json" });
    expect(js(h)).toBeNull();
    expect(js(new Headers({ Origin: "https://evil.example", "Content-Type": "application/json" }))).toEqual(cs);
  });

  it("badContentLengthComesAfter415AndOriginIsExact", () => {
    expect(js(jsonHeaders({ "Content-Type": "text/plain", "Content-Length": "12x" }))).toEqual(unsupported);
    expect(js(jsonHeaders({ "Content-Length": " 12 " }))).toBeNull();
    expect(js(jsonHeaders({ "Content-Length": "+5" }))).toEqual(badRequest);
    expect(js(jsonHeaders({ Origin: GOOD + "/" }))).toEqual(cs);
    expect(js(jsonHeaders({ Origin: "https://APP.example.test" }))).toEqual(cs);
    expect(js(jsonHeaders({ "Sec-Fetch-Site": "" }))).toBeNull();
  });

  it("emptyOriginValueIsRefused", () => {
    // Fail closed: a present but empty Origin is not https://<Host>.
    expect(js(jsonHeaders({ Origin: "" }))).toEqual(cs);
  });

  it("headerNamesAreCaseInsensitive", () => {
    expect(js({ ORIGIN: "https://evil.example", "content-type": "application/json" })).toEqual(cs);
    expect(js({ "SEC-FETCH-SITE": "cross-site", "CONTENT-TYPE": "application/json" })).toEqual(cs);
  });
});

describe("headers", () => {
  it("securityHeadersAreTheThreeFixedOnes", () => {
    const m = new Map(SECURITY_HEADERS);
    expect(SECURITY_HEADERS.length).toBe(3);
    expect(m.get("Content-Security-Policy")).toBe(
      "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'",
    );
    expect(m.get("X-Content-Type-Options")).toBe("nosniff");
    expect(m.get("Referrer-Policy")).toBe("same-origin");
  });
});
