// The SPA catch-all (fastapi-react `test_spa.py`, go-react `spa.go`, `TestSPAServing`, `TestSPAHandlerDefensive500s`, the
// SPA rows of `TestSecurityHeadersOnEveryResponse`), run through the real app with a static directory.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AccessRejected, Reason } from "../../appplatform/access.js";
import { JobsHandler } from "../../appplatform/jobs.js";
import { createApp } from "../main.js";
import { cleanName, decodeRequestPath, serveSpa } from "../spa.js";
import { EMAIL, FakeDb, FakeEnqueuer } from "./api_harness.js";

const INDEX = "<!doctype html><title>spa</title>";
const HASHED = "public, max-age=31536000, immutable";
const SENTINEL = "SENTINEL-do-not-serve-7f3a9c1e";
const CONTROL = "control-file-inside-the-static-dir";
const CSP = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'";

let base: string;
let root: string;

beforeAll(() => {
  base = mkdtempSync(path.join(tmpdir(), "spa-test-"));
  root = path.join(base, "static");
  mkdirSync(path.join(root, "assets"), { recursive: true });
  writeFileSync(path.join(root, "index.html"), INDEX);
  writeFileSync(path.join(root, "assets", "app-abc123.js"), "console.log(1)");
  writeFileSync(path.join(root, "assets", "app-abc123.css"), "a{}");
  writeFileSync(path.join(root, "robots.txt"), "User-agent: *\n");
  writeFileSync(path.join(root, "control.txt"), CONTROL);
  writeFileSync(path.join(root, "favicon.svg"), "<svg/>");
  writeFileSync(path.join(root, "blob.unknownext"), "x");
  mkdirSync(path.join(root, "docs"));
  // One level above the static dir: nothing may ever serve it.
  writeFileSync(path.join(base, "secret.txt"), SENTINEL);
  writeFileSync(path.join(base, "app.yaml"), SENTINEL);
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function build(staticDir: string | null, db = new FakeDb(), logs: string[] = []) {
  return createApp({
    verifier: {
      verify: (token: string) => (token === "" ? Promise.reject(new AccessRejected(Reason.MISSING)) : Promise.resolve(token)),
    },
    jobs: new JobsHandler(Buffer.from("s3cret"), new Map([["add-note", () => undefined]])),
    store: db,
    enqueuer: new FakeEnqueuer(),
    notifs: null,
    declaredApp: { name: "x", notifs: false, notifsId: "" },
    staticDir,
    clock: () => 0,
    log: (l) => logs.push(l),
    draining: () => false,
  });
}

async function get(method: string, p: string, app = build(root)) {
  const res = await app.request(p, { method, headers: { host: "app.example.test" } });
  return { res, text: await res.text() };
}

type Row = [string, string, number, string, string | null];
const CASES: Record<string, Row> = {
  root: ["GET", "/", 200, INDEX, "no-cache"],
  "index.html": ["GET", "/index.html", 200, INDEX, "no-cache"],
  "client route": ["GET", "/some/route", 200, INDEX, "no-cache"],
  "trailing slash": ["GET", "/some/route/", 200, INDEX, "no-cache"],
  "cdn-cgi falls to spa": ["GET", "/cdn-cgi/access/logout", 200, INDEX, "no-cache"],
  "hashed asset": ["GET", "/assets/app-abc123.js", 200, "console.log(1)", HASHED],
  "root file": ["GET", "/robots.txt", 200, "User-agent: *\n", "no-cache"],
  "missing asset": ["GET", "/assets/x.js", 404, "not found\n", null],
  "missing asset noext": ["GET", "/assets/x", 404, "not found\n", null],
  "assets dir": ["GET", "/assets/", 404, "not found\n", null],
  "assets bare": ["GET", "/assets", 404, "not found\n", null],
  favicon: ["GET", "/favicon.ico", 404, "not found\n", null],
  "missing with ext": ["GET", "/docs/guide.html", 404, "not found\n", null],
  "head route": ["HEAD", "/some/route", 200, "", "no-cache"],
  "head missing": ["HEAD", "/favicon.ico", 404, "", null],
  post: ["POST", "/", 405, "method not allowed\n", null],
  "put route": ["PUT", "/some/route", 405, "method not allowed\n", null],
  "post healthz": ["POST", "/healthz", 405, "method not allowed\n", null],
};

describe("SPA serving", () => {
  it.each(Object.entries(CASES))("%s", async (_name, [method, p, status, body, cache]) => {
    const { res, text } = await get(method, p);
    expect([res.status, text, res.headers.get("cache-control")]).toEqual([status, body, cache]);
  });

  it("a directory that exists is a client route, not a listing", async () => {
    const { res, text } = await get("GET", "/docs");
    expect([res.status, text]).toEqual([200, INDEX]);
  });

  it.each([
    ["POST", "/"],
    ["PUT", "/some/route"],
    ["DELETE", "/assets/app-abc123.js"],
  ])("%s %s is 405 with Allow: GET, HEAD", async (method, p) => {
    const { res } = await get(method, p);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  });

  it("HEAD has the GET content length and no body", async () => {
    const got = await get("GET", "/assets/app-abc123.js");
    const head = await get("HEAD", "/assets/app-abc123.js");
    expect(head.res.status).toBe(200);
    expect(head.text).toBe("");
    expect(head.res.headers.get("content-length")).toBe(got.res.headers.get("content-length"));
    expect(head.res.headers.get("content-length")).toBe(String("console.log(1)".length));
    expect(head.res.headers.get("cache-control")).toBe(HASHED);
  });

  it.each([
    ["/", "text/html; charset=utf-8"],
    ["/assets/app-abc123.js", "text/javascript; charset=utf-8"],
    ["/assets/app-abc123.css", "text/css; charset=utf-8"],
    ["/favicon.svg", "image/svg+xml"],
    ["/robots.txt", "text/plain; charset=utf-8"],
    ["/blob.unknownext", "application/octet-stream"],
  ])("%s has content type %s", async (p, want) => {
    const { res } = await get("GET", p);
    expect(res.headers.get("content-type")).toBe(want);
  });

  it("an unnameable path is a 404 or a client route, never a 500", async () => {
    expect((await get("GET", "/" + "a".repeat(300))).res.status).toBe(200);
    expect((await get("GET", "/assets/" + "b".repeat(300) + ".js")).res.status).toBe(404);
  });

  it("missing paths are text/plain", async () => {
    for (const p of ["/assets/y.js", "/favicon.ico"]) {
      expect((await get("GET", p)).res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    }
  });
});

describe("traversal", () => {
  it("cleanName collapses dots and slashes", () => {
    expect(cleanName("/")).toBe("index.html");
    expect(cleanName("")).toBe("index.html");
    expect(cleanName("/../../etc/passwd")).toBe("etc/passwd");
    expect(cleanName("//a//b/../c")).toBe("a/c");
    expect(cleanName("/assets/../index.html")).toBe("index.html");
    expect(cleanName("/some/route/")).toBe("some/route");
  });

  // The raw forms, exactly as given: an HTTP client or the URL parser would normalise some of them away first.
  const RAW = [
    "/../secret.txt",
    "/../app.yaml",
    "/assets/../../secret.txt",
    "/assets/../../app.yaml",
    "/../../secret.txt",
    "/..\\secret.txt",
    "/assets/..\\..\\secret.txt",
    "\\..\\secret.txt",
    "/%2e%2e/secret.txt",
    "/..%2fsecret.txt",
    "/..%2fapp.yaml",
    "/%252e%252e/secret.txt",
    "/..%252fsecret.txt",
    "/..%5csecret.txt",
    "/assets/..%2f..%2fsecret.txt",
    "/./../secret.txt",
    "//../secret.txt",
  ];

  it.each(RAW)("serveSpa never serves the sentinel for %s", async (p) => {
    for (const given of [p, decodeRequestPath(p)]) {
      const res = await serveSpa(root, "GET", given);
      expect(res.status === 200 || res.status === 404).toBe(true);
      expect((await res.text()).includes(SENTINEL)).toBe(false);
    }
  });

  it("serveSpa maps a climbing path onto the build directory", async () => {
    const res = await serveSpa(root, "GET", "/../../control.txt");
    expect([res.status, await res.text()]).toEqual([200, CONTROL]);
    const index = await serveSpa(root, "GET", "/../../etc/passwd");
    expect([index.status, await index.text()]).toEqual([200, INDEX]);
  });

  // Through the whole app: the URL parser and the app's own decode both run.
  const URLS = [
    "/..%2fapp.yaml",
    "/..%2fsecret.txt",
    "/assets/../index.html",
    "/assets/../../secret.txt",
    "/%2e%2e/secret.txt",
    "/%2e%2e%2fsecret.txt",
    "/%252e%252e%252fsecret.txt",
    "/..%252fapp.yaml",
    "/..%5csecret.txt",
    "/assets/..%5c..%5csecret.txt",
    "/assets/%2e%2e/%2e%2e/secret.txt",
    "/..\\secret.txt",
  ];

  it.each(URLS)("the app never serves the sentinel for %s", async (p) => {
    const { res, text } = await get("GET", p);
    expect([200, 404]).toContain(res.status);
    expect(text.includes(SENTINEL)).toBe(false);
  });

  it("the control file is served by its plain name", async () => {
    const { res, text } = await get("GET", "/control.txt");
    expect([res.status, text]).toEqual([200, CONTROL]);
  });

  it("an encoded dot segment inside the build stays inside it", async () => {
    const { res, text } = await get("GET", "/assets/%2e%2e/control.txt");
    expect([res.status, text]).toEqual([200, CONTROL]);
  });

  it("a NUL in the path is not found, not a crash", async () => {
    const res = await serveSpa(root, "GET", "/a\u0000b.js");
    expect(res.status).toBe(404);
    const viaApp = await get("GET", "/a%00b.js");
    expect(viaApp.res.status).toBe(404);
  });
});

describe("defensive cases", () => {
  it("a read error that is not 'no such file' propagates (the app turns it into a plain 500, see spa_error.test.ts)", async () => {
    const refuse = (): Promise<never> => Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" }));
    await expect(serveSpa(root, "GET", "/index.html", refuse)).rejects.toThrow("denied");
    await expect(serveSpa(root, "GET", "/some/route", refuse)).rejects.toThrow("denied");
  });

  it("a root that is not a directory serves nothing (ENOTDIR is a missing file)", async () => {
    const { res, text } = await get("GET", "/index.html", build(path.join(root, "robots.txt")));
    expect([res.status, text]).toEqual([404, "not found\n"]);
  });

  it("a missing index is a plain 404", async () => {
    const empty = path.join(base, "empty");
    mkdirSync(empty, { recursive: true });
    const { res, text } = await get("GET", "/some/route", build(empty));
    expect([res.status, text]).toEqual([404, "not found\n"]);
  });

  it("without a static dir nothing is served", async () => {
    const { res, text } = await get("GET", "/", build(null));
    expect([res.status, text]).toEqual([404, "not found\n"]);
  });
});

describe("routes win over the SPA", () => {
  it("registered routes answer, not index.html", async () => {
    expect((await get("GET", "/healthz")).text).toBe("ok\n");
    const unauthorized = await get("POST", "/_jobs/add-note");
    expect([unauthorized.res.status, unauthorized.text]).toEqual([401, "unauthorized\n"]);
    const wrong = await get("GET", "/_jobs/add-note");
    expect([wrong.res.status, wrong.res.headers.get("allow")]).toEqual([405, "POST"]);
    const encoded = await get("GET", "/_jobs%2fadd-note");
    expect([encoded.res.status, encoded.res.headers.get("allow")]).toEqual([405, "POST"]);
  });

  it("api paths never fall to the SPA", async () => {
    const app = build(root);
    const unauth = await app.request("/api/nope", { headers: { host: "app.example.test" } });
    expect([unauth.status, await unauth.json()]).toEqual([401, { error: "unauthenticated" }]);
    const headers = { host: "app.example.test", "cf-access-jwt-assertion": EMAIL };
    const missing = await app.request("/api/nope", { headers });
    expect([missing.status, await missing.json()]).toEqual([404, { error: "not_found" }]);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    const bare = await app.request("/api", { headers });
    expect([bare.status, await bare.json()]).toEqual([404, { error: "not_found" }]);
    const wrong = await app.request("/api/items", { method: "DELETE", headers });
    expect([wrong.status, await wrong.json()]).toEqual([405, { error: "method_not_allowed" }]);
  });

  it.each([
    ["GET", "/"],
    ["GET", "/favicon.ico"],
    ["POST", "/"],
    ["GET", "/cdn-cgi/access/logout"],
    ["GET", "/assets/app-abc123.js"],
  ])("security headers on %s %s", async (method, p) => {
    const { res } = await get(method, p);
    expect(res.headers.get("content-security-policy")).toBe(CSP);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("same-origin");
  });

  it("SPA requests record no member", async () => {
    const db = new FakeDb();
    await get("GET", "/some/route", build(root, db));
    expect(db.members.size).toBe(0);
  });
});
