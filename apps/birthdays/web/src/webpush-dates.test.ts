import { afterEach, describe, expect, it, vi } from "vitest";
import { draftTag } from "./draft";
import { DEVICE_KEY_PREFIX } from "./webpush";
import { datesDeviceReader, datesPushEnv, datesSubscriptionReader, datesWebPush, datesWebPushServer } from "./webpush-dates";
import { endpointFingerprint } from "./webpush-util";

const FP = "3d2f8d29d0444eebbae1ab6eabf476fa";
const SETTINGS = {
  auto_remind: true,
  default_offsets: [7],
  send_hour: 7,
  time_zone: "America/Los_Angeles",
  default_ntfy: "main",
  ntfy: false,
  destinations: 1,
  stale_destinations: 0,
};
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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getKey", () => {
  it("maps enabled, disabled, unavailable and generic", async () => {
    const s = datesWebPushServer();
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

  it("passes an abort signal and maps an aborted request to unavailable", async () => {
    const f = stubHanging();
    const s = datesWebPushServer(20);
    expect(await s.getKey()).toEqual({ ok: false, kind: "unavailable" });
    const init = f.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(init?.signal instanceof AbortSignal).toBe(true);
  });
});

describe("list", () => {
  it("keeps only webpush rows and their fields", async () => {
    stub(
      json(200, {
        destinations: [{ id: 1, kind: "discord", label: "d", hint: "", stale: false }, DEST],
      }),
    );
    expect(await datesWebPushServer().list()).toEqual({
      ok: true,
      rows: [{ id: 7, kind: "webpush", label: "Chrome on Linux", fingerprint: FP, expired: false }],
    });
  });

  it("maps failures", async () => {
    const s = datesWebPushServer();
    stub(json(500, { error: "x" }));
    expect(await s.list()).toEqual({ ok: false, kind: "unavailable" });
    stub(json(200, { destinations: "nope" }));
    expect(await s.list()).toEqual({ ok: false, kind: "unavailable" });
  });
});

describe("register", () => {
  it("maps success to the row", async () => {
    stub(json(201, { destination: DEST, settings: SETTINGS }));
    expect(await datesWebPushServer().register(REG)).toEqual({
      ok: true,
      row: { id: 7, kind: "webpush", label: "Chrome on Linux", fingerprint: FP, expired: false },
    });
  });

  it("sends standalone from the page, true in an installed app and false in a tab", async () => {
    const f = stub(json(201, { destination: DEST, settings: SETTINGS }));
    vi.stubGlobal("navigator", { standalone: true });
    await datesWebPushServer().register(REG);
    expect(JSON.parse(String(((f.mock.calls[0] as unknown[])[1] as RequestInit).body)).standalone).toBe(true);
    vi.stubGlobal("navigator", { standalone: false });
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    await datesWebPushServer().register(REG);
    expect(JSON.parse(String(((f.mock.calls[1] as unknown[])[1] as RequestInit).body)).standalone).toBe(false);
  });

  it("maps each server kind to itself and a network or generic failure to unavailable", async () => {
    const s = datesWebPushServer();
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
  it("maps success, not_found, destination_changed and other failures", async () => {
    const s = datesWebPushServer();
    stub(json(200, { settings: SETTINGS }));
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
  const calls: Array<[string, (s: ReturnType<typeof datesWebPushServer>) => Promise<{ ok: boolean; kind?: string }>]> = [
    ["getKey", (s) => s.getKey()],
    ["list", (s) => s.list()],
    ["register", (s) => s.register(REG)],
    ["remove", (s) => s.remove(7)],
  ];

  for (const [name, call] of calls) {
    it(`${name}: unauthenticated and session_expired map to session_ended`, async () => {
      const s = datesWebPushServer();
      stub(json(401, { error: "unauthenticated" }));
      expect(await call(s)).toEqual({ ok: false, kind: "session_ended" });
      // A non-JSON 200 (the login page) is an expired session.
      stub(new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } }));
      expect(await call(s)).toEqual({ ok: false, kind: "session_ended" });
    });

    it(`${name}: a request that never settles is aborted by the timeout and maps to unavailable`, async () => {
      stubHanging();
      expect(await call(datesWebPushServer(20))).toEqual({ ok: false, kind: "unavailable" });
    });
  }
});

describe("datesPushEnv standalone", () => {
  function setNavStandalone(v: boolean | undefined) {
    Object.defineProperty(navigator, "standalone", { value: v, configurable: true });
  }
  function setMatch(v: boolean) {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: v && q === "(display-mode: standalone)" }));
  }
  afterEach(() => {
    Reflect.deleteProperty(navigator, "standalone");
  });

  it("is true from navigator.standalone, true from display-mode, false from neither", () => {
    setMatch(false);
    setNavStandalone(true);
    expect(datesPushEnv().standalone).toBe(true);
    setNavStandalone(undefined);
    setMatch(true);
    expect(datesPushEnv().standalone).toBe(true);
    setMatch(false);
    expect(datesPushEnv().standalone).toBe(false);
  });

  it("carries the bounded-registration timeout", () => {
    expect(datesPushEnv().registrationTimeoutMs).toBe(10_000);
    expect(datesPushEnv(5).registrationTimeoutMs).toBe(5);
  });
});

describe("datesPushEnv registration and hasPush", () => {
  it("registers /sw.js at scope / and resolves to ready", async () => {
    const ready = { tag: "ready" };
    const register = vi.fn(() => Promise.resolve({}));
    vi.stubGlobal("navigator", { serviceWorker: { register, ready: Promise.resolve(ready) } });
    const got = await datesPushEnv().registration();
    expect(register.mock.calls.length).toBe(1);
    expect(register.mock.calls[0]).toEqual(["/sw.js", { scope: "/" }]);
    expect(got === (ready as unknown)).toBe(true);
  });

  it("hasPush is true only when serviceWorker, PushManager and Notification all exist", () => {
    vi.stubGlobal("navigator", { serviceWorker: {} });
    vi.stubGlobal("PushManager", function PushManager() {});
    vi.stubGlobal("Notification", function Notification() {});
    expect(datesPushEnv().hasPush).toBe(true);
    vi.stubGlobal("navigator", {});
    expect(datesPushEnv().hasPush).toBe(false);
    vi.stubGlobal("navigator", { serviceWorker: {} });
    Reflect.deleteProperty(window, "PushManager");
    expect(datesPushEnv().hasPush).toBe(false);
    vi.stubGlobal("PushManager", function PushManager() {});
    Reflect.deleteProperty(window, "Notification");
    expect(datesPushEnv().hasPush).toBe(false);
  });
});

describe("datesWebPush", () => {
  it("keys the device record by the draft tag of the email", () => {
    localStorage.clear();
    const tag = draftTag("a@b.c");
    const key = DEVICE_KEY_PREFIX + tag;
    const other = DEVICE_KEY_PREFIX + draftTag("x@y.z");
    localStorage.setItem(key, JSON.stringify({ user: tag, rowId: 3, fingerprint: FP }));
    localStorage.setItem(other, "kept");
    datesWebPush("a@b.c").forgetRow(3);
    expect(localStorage.getItem(key)).toBe(null);
    expect(localStorage.getItem(other)).toBe("kept");
    localStorage.clear();
  });
});

describe("datesSubscriptionReader", () => {
  function stubSw(getRegistration: () => Promise<unknown>) {
    vi.stubGlobal("navigator", { serviceWorker: { getRegistration, register: vi.fn() } });
    vi.stubGlobal("PushManager", function PushManager() {});
  }

  it("reads permission from Notification, default when absent", () => {
    for (const p of ["denied", "granted", "default"]) {
      vi.stubGlobal("Notification", { permission: p });
      expect(datesSubscriptionReader().permission()).toBe(p);
    }
    Reflect.deleteProperty(globalThis, "Notification");
    expect(datesSubscriptionReader().permission()).toBe("default");
  });

  it("maps a subscription to the endpointFingerprint and never registers or subscribes", async () => {
    const endpoint = "https://push.example/abc";
    const subscribe = vi.fn();
    const register = vi.fn();
    const getSubscription = vi.fn(() => Promise.resolve({ endpoint }));
    vi.stubGlobal("navigator", {
      serviceWorker: { getRegistration: () => Promise.resolve({ pushManager: { getSubscription, subscribe } }), register },
    });
    vi.stubGlobal("PushManager", function PushManager() {});
    const r = await datesSubscriptionReader().read();
    expect(r).toEqual({ s: "subscribed", endpoint, fingerprint: endpointFingerprint(endpoint) });
    expect(subscribe.mock.calls.length).toBe(0);
    expect(register.mock.calls.length).toBe(0);
  });

  it("reads none for no registration, no subscription, no PushManager and a rejection", async () => {
    stubSw(() => Promise.resolve(undefined));
    expect(await datesSubscriptionReader().read()).toEqual({ s: "none" });
    stubSw(() => Promise.resolve({ pushManager: { getSubscription: () => Promise.resolve(null) } }));
    expect(await datesSubscriptionReader().read()).toEqual({ s: "none" });
    stubSw(() => Promise.resolve({ pushManager: { getSubscription: () => Promise.reject(new Error("x")) } }));
    expect(await datesSubscriptionReader().read()).toEqual({ s: "none" });
    stubSw(() => Promise.reject(new Error("x")));
    expect(await datesSubscriptionReader().read()).toEqual({ s: "none" });
    vi.stubGlobal("navigator", { serviceWorker: { getRegistration: () => Promise.resolve({}) } });
    Reflect.deleteProperty(globalThis, "PushManager");
    expect(await datesSubscriptionReader().read()).toEqual({ s: "none" });
  });
});

describe("datesDeviceReader", () => {
  it("reads the stored record under the same key datesWebPush uses", () => {
    const user = draftTag("a@example.com");
    const rec = { user, rowId: 7, fingerprint: FP };
    localStorage.setItem(DEVICE_KEY_PREFIX + user, JSON.stringify(rec));
    expect(datesDeviceReader("a@example.com").read()).toEqual(rec);
    expect(datesDeviceReader("b@example.com").read()).toBe(null);
    localStorage.clear();
  });
});
