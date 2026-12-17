// go-react `TestSPAHandlerDefensive500s`: a file that is present but unreadable (a permission or I/O error, not "no such
// file") is a plain-text 500 through the app, never a client route serving index.html. The read is faked at the fs
// boundary because a permission denial cannot be produced when the tests run as root.
import { describe, expect, it, vi } from "vitest";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  readFile: vi.fn(() => Promise.reject(Object.assign(new Error("EACCES: permission denied, open '/secret/path'"), { code: "EACCES" }))),
}));

const { JobsHandler } = await import("../../appplatform/jobs.js");
const { createApp } = await import("../main.js");
const { FakeDb, FakeEnqueuer } = await import("./api_harness.js");

describe("an unreadable static file", () => {
  it("is a plain-text 500 with the security headers, and the log names the class only", async () => {
    const logs: string[] = [];
    const app = createApp({
      verifier: null,
      jobs: new JobsHandler(Buffer.from("s3cret"), new Map([["add-note", () => undefined]])),
      store: new FakeDb(),
      enqueuer: new FakeEnqueuer(),
      notifs: null,
      declaredApp: { name: "x", notifs: false, notifsId: "" },
      staticDir: "/nonexistent-static",
      clock: () => 0,
      log: (l) => logs.push(l),
      draining: () => false,
    });
    for (const p of ["/index.html", "/some/route", "/"]) {
      const res = await app.request(p, { headers: { host: "app.example.test" } });
      expect([res.status, await res.text()]).toEqual([500, "internal error\n"]);
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
    expect(logs.some((l) => l.startsWith("request panicked") && l.includes("class="))).toBe(true);
    expect(logs.join("\n").includes("/secret/path")).toBe(false);
  });
});
