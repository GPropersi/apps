import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiResult, WebPushKey } from "./api";
import { sha256Hex } from "./sha256";
import { DEVICE_KEY_PREFIX } from "./webpush";
import { appPushEnv, appWebPush, appWebPushServer, type KeyGoneListener } from "./webpush-app";

const FP = "3d2f8d29d0444eebbae1ab6eabf476fa";
const PHONE = { ntfy: false, destinations: 1, stale_destinations: 0 };
const DEST = { id: 7, kind: "webpush", label: "Chrome on Linux", hint: "", stale: false, fingerprint: FP, expired: false };
const REG = { subscription: { endpoint: "https://push.example/x", keys: { p256dh: "k", auth: "a" } }, device: "Chrome on Linux" };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stub(res: Response | (() => Promise<Response>)) {
  const f = vi.fn(typeof res === "function" ? res : () => Promise.resolve(res));
  vi.stubGlobal("fetch", f);
  return f;
}

// A fetch that never settles on its own but rejects when its signal aborts (as the real one does).
function stubHanging() {
  const f = vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(new TypeError("aborted")));
      }),
  );
  vi.stubGlobal("fetch", f);
  return f;
}

function listener(): KeyGoneListener & { count: number } {
  const l = {
    count: 0,
    keyGone() {
      l.count += 1;
    },
  };
  return l;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getKey", () => {
  it("maps enabled, disabled, unavailable and generic", async () => {
    const s = appWebPushServer();
    stub(json(200, { state: "enabled", public_key: "BKEY" }));
    expect(await s.getKey()).toEqual({ ok: true, publicKey: "BKEY" });
    stub(json(200, { state: "disabled" }));
    expect(await s.getKey()).toEqual({ ok: false, kind: "webpush_disabled" });
    stub(json(200, { state: "unavailable" }));
    expect(await s.getKey()).toEqual({ ok: false, kind: "unavailable" });
    stub(json(400, { error: "something_new" }));
    expect(await s.getKey()).toEqual({ ok: false, kind: "unavailable" });
    stub(json(503, {}));
    expect(await s.getKey()).toEqual({ ok: false, kind: "unavailable" });
  });

  it("passes an abort signal", async () => {
    const f = stubHanging();
    expect(await appWebPushServer(20).getKey()).toEqual({ ok: false, kind: "unavailable" });
    const init = f.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.signal instanceof AbortSignal).toBe(true);
  });

  it("returns the probe result once, without a request, then asks the server", async () => {
    const f = stub(json(200, { state: "enabled", public_key: "SECOND" }));
    const probe: ApiResult<WebPushKey> = { kind: "ok", data: { state: "enabled", public_key: "FIRST" } };
    const s = appWebPushServer(20_000, probe);
    expect(await s.getKey()).toEqual({ ok: true, publicKey: "FIRST" });
    expect(f.mock.calls.length).toBe(0);
    expect(await s.getKey()).toEqual({ ok: true, publicKey: "SECOND" });
    expect(f.mock.calls.length).toBe(1);
  });

  it("returns a failed probe once without a request or a report", async () => {
    const f = stub(json(200, { state: "disabled" }));
    const l = listener();
    const s = appWebPushServer(20_000, { kind: "not_found" }, l);
    expect(await s.getKey()).toEqual({ ok: false, kind: "unavailable" });
    expect(f.mock.calls.length).toBe(0);
    expect(l.count).toBe(0);
    expect(await s.getKey()).toEqual({ ok: false, kind: "webpush_disabled" });
  });

  it("reports a later not_found answer once, and not a 5xx, timeout, disabled or session answer", async () => {
    const l = listener();
    const s = appWebPushServer(20, undefined, l);
    stub(json(503, {}));
    await s.getKey();
    stubHanging();
    await s.getKey();
    stub(json(200, { state: "disabled" }));
    await s.getKey();
    stub(json(401, { error: "unauthenticated" }));
    await s.getKey();
    expect(l.count).toBe(0);
    stub(json(404, { error: "not_found" }));
    expect(await s.getKey()).toEqual({ ok: false, kind: "unavailable" });
    expect(l.count).toBe(1);
    await s.getKey();
    expect(l.count).toBe(1);
  });
});

describe("list", () => {
  it("keeps only webpush rows and their fields", async () => {
    stub(json(200, { destinations: [{ id: 1, kind: "discord", label: "d", hint: "", stale: false }, DEST] }));
    expect(await appWebPushServer().list()).toEqual({
      ok: true,
      rows: [{ id: 7, kind: "webpush", label: "Chrome on Linux", fingerprint: FP, expired: false }],
    });
  });

  it("maps failures", async () => {
    const s = appWebPushServer();
    stub(json(500, { error: "x" }));
    expect(await s.list()).toEqual({ ok: false, kind: "unavailable" });
    stub(json(200, { destinations: "nope" }));
    expect(await s.list()).toEqual({ ok: false, kind: "unavailable" });
  });
});

describe("register", () => {
  it("maps success to the row", async () => {
    stub(json(201, { destination: DEST, phone: PHONE }));
    expect(await appWebPushServer().register(REG)).toEqual({
      ok: true,
      row: { id: 7, kind: "webpush", label: "Chrome on Linux", fingerprint: FP, expired: false },
    });
  });

  it("maps each allow-listed kind to itself and anything else to unavailable", async () => {
    const s = appWebPushServer();
    for (const kind of [
      "webpush_disabled",
      "webpush_unavailable",
      "invalid_endpoint",
      "invalid_subscription",
      "webpush_limit",
      "too_many_destinations",
      "not_webpush",
      "not_found",
    ]) {
      stub(json(400, { error: kind }));
      expect(await s.register(REG)).toEqual({ ok: false, kind });
    }
    stub(json(400, { error: "mystery" }));
    expect(await s.register(REG)).toEqual({ ok: false, kind: "unavailable" });
    stub(() => Promise.reject(new TypeError("network")));
    expect(await s.register(REG)).toEqual({ ok: false, kind: "unavailable" });
  });
});

describe("remove", () => {
  it("maps success, not_found, destination_changed, notify_unavailable and other failures", async () => {
    const s = appWebPushServer();
    stub(json(200, { phone: PHONE }));
    expect(await s.remove(7)).toEqual({ ok: true });
    stub(json(404, { error: "not_found" }));
    expect(await s.remove(7)).toEqual({ ok: false, kind: "not_found" });
    stub(json(409, { error: "destination_changed" }));
    expect(await s.remove(7)).toEqual({ ok: false, kind: "destination_changed" });
    stub(json(500, { error: "notify_unavailable" }));
    expect(await s.remove(7)).toEqual({ ok: false, kind: "notify_unavailable" });
    stub(json(400, { error: "mystery" }));
    expect(await s.remove(7)).toEqual({ ok: false, kind: "unavailable" });
  });
});

describe("session failures and timeouts", () => {
  const calls: Array<[string, (s: ReturnType<typeof appWebPushServer>) => Promise<{ ok: boolean; kind?: string }>]> = [
    ["getKey", (s) => s.getKey()],
    ["list", (s) => s.list()],
    ["register", (s) => s.register(REG)],
    ["remove", (s) => s.remove(7)],
  ];

  for (const [name, call] of calls) {
    it(`${name}: unauthenticated and session_expired map to session_ended`, async () => {
      const s = appWebPushServer();
      stub(json(401, { error: "unauthenticated" }));
      expect(await call(s)).toEqual({ ok: false, kind: "session_ended" });
      stub(new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } }));
      expect(await call(s)).toEqual({ ok: false, kind: "session_ended" });
    });

    it(`${name}: a request that never settles is aborted by the timeout and maps to unavailable`, async () => {
      stubHanging();
      expect(await call(appWebPushServer(20))).toEqual({ ok: false, kind: "unavailable" });
    });
  }
});

describe("appPushEnv", () => {
  function setNavStandalone(v: boolean | undefined) {
    Object.defineProperty(navigator, "standalone", { value: v, configurable: true });
  }
  function setMatch(v: boolean) {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: v && q === "(display-mode: standalone)" }));
  }
  afterEach(() => {
    Reflect.deleteProperty(navigator, "standalone");
  });

  it("standalone is true from navigator.standalone, true from display-mode, false from neither", () => {
    setMatch(false);
    setNavStandalone(true);
    expect(appPushEnv().standalone).toBe(true);
    setNavStandalone(undefined);
    setMatch(true);
    expect(appPushEnv().standalone).toBe(true);
    setMatch(false);
    expect(appPushEnv().standalone).toBe(false);
  });

  it("carries the bounded-registration timeout", () => {
    expect(appPushEnv().registrationTimeoutMs).toBe(10_000);
    expect(appPushEnv(5).registrationTimeoutMs).toBe(5);
  });

  it("registers /sw.js at scope / lazily and resolves to ready", async () => {
    const ready = { tag: "ready" };
    const register = vi.fn(() => Promise.resolve({}));
    vi.stubGlobal("navigator", { serviceWorker: { register, ready: Promise.resolve(ready) } });
    const env = appPushEnv();
    expect(register.mock.calls.length).toBe(0);
    const got = await env.registration();
    expect(register.mock.calls[0]).toEqual(["/sw.js", { scope: "/" }]);
    expect(got === (ready as unknown)).toBe(true);
  });

  it("hasPush is true only when serviceWorker, PushManager and Notification all exist", () => {
    vi.stubGlobal("navigator", { serviceWorker: {} });
    vi.stubGlobal("PushManager", function PushManager() {});
    vi.stubGlobal("Notification", function Notification() {});
    expect(appPushEnv().hasPush).toBe(true);
    vi.stubGlobal("navigator", {});
    expect(appPushEnv().hasPush).toBe(false);
    vi.stubGlobal("navigator", { serviceWorker: {} });
    Reflect.deleteProperty(window, "PushManager");
    expect(appPushEnv().hasPush).toBe(false);
    vi.stubGlobal("PushManager", function PushManager() {});
    Reflect.deleteProperty(window, "Notification");
    expect(appPushEnv().hasPush).toBe(false);
  });
});

describe("appWebPush", () => {
  it("keys the device record by the sha256 of the lower-cased email", () => {
    localStorage.clear();
    const tag = sha256Hex("a@b.c");
    const key = DEVICE_KEY_PREFIX + tag;
    const other = DEVICE_KEY_PREFIX + sha256Hex("x@y.z");
    localStorage.setItem(key, JSON.stringify({ user: tag, rowId: 3, fingerprint: FP }));
    localStorage.setItem(other, "kept");
    appWebPush("A@B.C").forgetRow(3);
    expect(localStorage.getItem(key)).toBe(null);
    expect(localStorage.getItem(other)).toBe("kept");
    localStorage.clear();
  });

  it("derives the same user key for differently-cased emails", () => {
    localStorage.clear();
    const tag = sha256Hex("a@b.c");
    const key = DEVICE_KEY_PREFIX + tag;
    localStorage.setItem(key, JSON.stringify({ user: tag, rowId: 3, fingerprint: FP }));
    appWebPush("a@B.c").forgetRow(3);
    expect(localStorage.getItem(key)).toBe(null);
    localStorage.clear();
  });
});
