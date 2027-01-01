import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadExport, EXPORT_TIMEOUT_MS, filenameOf } from "./exportCsv";

const csvHeaders = (extra: Record<string, string> = {}) => ({ "Content-Type": "text/csv", ...extra });
let clicked: string[] = [];
let revoked = 0;

beforeEach(() => {
  clicked = [];
  revoked = 0;
  URL.createObjectURL = vi.fn(() => "blob:done-test");
  URL.revokeObjectURL = vi.fn(() => {
    revoked += 1;
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this.download);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const stubFetch = (fn: (init?: RequestInit) => Promise<Response>) => {
  const f = vi.fn((_path: string, init?: RequestInit) => fn(init));
  vi.stubGlobal("fetch", f);
  return f;
};

describe("downloadExport", () => {
  it("saves a 200 CSV under the Content-Disposition name and revokes the URL after a delay", async () => {
    vi.useFakeTimers();
    const f = stubFetch(() => Promise.resolve(new Response("a\n", { status: 200, headers: csvHeaders({ "Content-Disposition": 'attachment; filename="done-export-2026-12-31.csv"' }) })));
    const out = await downloadExport();
    expect(out.kind).toBe("saved");
    expect(clicked.join("|")).toBe("done-export-2026-12-31.csv");
    expect(revoked).toBe(0);
    await vi.advanceTimersByTimeAsync(999);
    expect(revoked).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(revoked).toBe(1);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("treats an opaque redirect as a sign-in failure and saves nothing", async () => {
    stubFetch(() => Promise.resolve({ status: 0, ok: false, type: "opaqueredirect", headers: new Headers() } as Response));
    expect((await downloadExport()).kind).toBe("session");
    expect(clicked.length).toBe(0);
  });

  it("falls back to done-export.csv without a usable header", async () => {
    stubFetch(() => Promise.resolve(new Response("a\n", { status: 200, headers: csvHeaders() })));
    await downloadExport();
    expect(clicked.join("|")).toBe("done-export.csv");
  });

  it("keeps the filename to one path-free segment", () => {
    const named = (cd: string) => filenameOf(new Response("", { headers: { "Content-Disposition": cd } }));
    expect(named('attachment; filename="../../etc/x.csv"')).toBe(".._.._etc_x.csv");
    expect(named('attachment; filename=""')).toBe("done-export.csv");
    expect(named("attachment")).toBe("done-export.csv");
  });

  it("answers rate_limited with Retry-After seconds, or null without it", async () => {
    stubFetch(() => Promise.resolve(new Response('{"error":"rate_limited"}', { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "420" } })));
    expect(JSON.stringify(await downloadExport())).toBe('{"kind":"rate_limited","retryAfter":420}');
    stubFetch(() => Promise.resolve(new Response('{"error":"rate_limited"}', { status: 429, headers: { "Content-Type": "application/json" } })));
    expect(JSON.stringify(await downloadExport())).toBe('{"kind":"rate_limited","retryAfter":null}');
  });

  it.each([
    ["a non-JSON 403", () => new Response("<html></html>", { status: 403, headers: { "Content-Type": "text/html" } })],
    ["a non-JSON 401", () => new Response("<html></html>", { status: 401, headers: { "Content-Type": "text/html" } })],
    ["a non-CSV 200 page", () => new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } })],
    ["a JSON 401 unauthenticated", () => new Response('{"error":"unauthenticated"}', { status: 401, headers: { "Content-Type": "application/json" } })],
  ])("treats %s as a sign-in failure and saves nothing", async (_n, make) => {
    stubFetch(() => Promise.resolve(make()));
    expect((await downloadExport()).kind).toBe("session");
    expect(clicked.length).toBe(0);
  });

  it.each([
    ["a 500", () => new Response('{"error":"internal"}', { status: 500, headers: { "Content-Type": "application/json" } })],
    ["a JSON 401 with another code", () => new Response('{"error":"other"}', { status: 401, headers: { "Content-Type": "application/json" } })],
    ["a JSON 403", () => new Response('{"error":"cross_site"}', { status: 403, headers: { "Content-Type": "application/json" } })],
    ["a 503 edge page",() => new Response("<html></html>", { status: 503, headers: { "Content-Type": "text/html" } })],
  ])("answers failed for %s", async (_n, make) => {
    stubFetch(() => Promise.resolve(make()));
    expect((await downloadExport()).kind).toBe("failed");
  });

  it("answers failed for a network error", async () => {
    stubFetch(() => Promise.reject(new Error("offline")));
    expect((await downloadExport()).kind).toBe("failed");
  });

  it("answers failed and saves nothing when the blob read rejects", async () => {
    const res = new Response("a\n", { status: 200, headers: csvHeaders() });
    vi.spyOn(res, "blob").mockRejectedValue(new Error("aborted mid-stream"));
    stubFetch(() => Promise.resolve(res));
    expect((await downloadExport()).kind).toBe("failed");
    expect(clicked.length).toBe(0);
  });

  it("gives up on a request still pending at 120 s", async () => {
    vi.useFakeTimers();
    stubFetch((init) => new Promise<Response>((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")))));
    const p = downloadExport();
    await vi.advanceTimersByTimeAsync(EXPORT_TIMEOUT_MS - 1);
    let settled = false;
    void p.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await p).kind).toBe("failed");
  });

  it("gives up on a blob read that hangs until the abort", async () => {
    vi.useFakeTimers();
    stubFetch((init) => {
      const res = new Response("a\n", { status: 200, headers: csvHeaders() });
      vi.spyOn(res, "blob").mockImplementation(
        () => new Promise<Blob>((_r, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")))),
      );
      return Promise.resolve(res);
    });
    const p = downloadExport();
    await vi.advanceTimersByTimeAsync(EXPORT_TIMEOUT_MS);
    expect((await p).kind).toBe("failed");
    expect(clicked.length).toBe(0);
  });

  it("makes exactly one GET to /api/export.csv", async () => {
    const f = stubFetch(() => Promise.resolve(new Response("a\n", { status: 200, headers: csvHeaders() })));
    await downloadExport();
    expect(String(f.mock.calls[0]?.[0])).toBe("/api/export.csv");
    expect(f.mock.calls[0]?.[1]?.method).toBe("GET");
  });
});
