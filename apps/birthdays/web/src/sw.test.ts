import { beforeEach, describe, expect, it, vi } from "vitest";
import swSource from "../public/sw.js?raw";
import { sha256Hex } from "./sha256";
import { memoryCaches } from "./test-caches";

const ORIGIN = "https://dates.example.com";
const FIXTURE_ENDPOINT = "https://fcm.googleapis.com/fcm/send/fixture-token-0001";
const FIXTURE_FP = "3d2f8d29d0444eebbae1ab6eabf476fa";

// 65-byte uncompressed P-256 point shape: 0x04 then 64 filler bytes.
const KEY_BYTES = Array.from({ length: 65 }, (_, i) => (i === 0 ? 4 : i));
const KEY_B64URL = btoa(String.fromCharCode(...KEY_BYTES))
  .replace(/\+/g, "-")
  .replace(/\//g, "_")
  .replace(/=+$/, "");

type Handler = (event: unknown) => void;
type Json = Record<string, unknown>;
type FakeClient = {
  url: string;
  focused?: boolean;
  focus: () => Promise<unknown>;
  navigate?: (u: string) => Promise<unknown>;
};
type Call = { path: string; init: Json | undefined };
type Route = (init: Json | undefined) => { status: number; body?: unknown; nonJson?: boolean } | "throw";

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function makeCrypto(): { subtle: { digest: (alg: string, data: Uint8Array) => Promise<ArrayBuffer> } } {
  const real = globalThis.crypto;
  if (real && real.subtle) {
    return real as unknown as ReturnType<typeof makeCrypto>;
  }
  return {
    subtle: {
      digest: async (_alg, data) => {
        const text = new TextDecoder().decode(data);
        return hexToBytes(sha256Hex(text)).buffer as ArrayBuffer;
      },
    },
  };
}

type Harness = ReturnType<typeof setup>;

function setup() {
  const listeners = new Map<string, Handler>();
  const shown: { title: string; options: Json }[] = [];
  const opened: string[] = [];
  const subscribeArgs: Json[] = [];
  const calls: Call[] = [];
  const routes = new Map<string, Route>();
  const state = { windows: [] as FakeClient[] };
  const fakeSelf = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, h: Handler) => listeners.set(type, h),
    registration: {
      showNotification: async (title: string, options: Json) => {
        shown.push({ title, options });
      },
      pushManager: {
        subscribe: async (args: Json) => {
          subscribeArgs.push(args);
          return sub("https://push.example.com/new", "NEWP", "NEWA");
        },
      },
    },
    clients: {
      matchAll: async () => state.windows,
      openWindow: async (u: string) => {
        opened.push(u);
      },
    },
    crypto: makeCrypto(),
    fetch: async (path: string, init?: Json) => {
      calls.push({ path, init });
      const route = routes.get(`${(init?.method as string) ?? "GET"} ${path}`);
      if (!route) return { status: 404, json: async () => ({}) };
      const r = route(init);
      if (r === "throw") throw new Error("network");
      return {
        status: r.status,
        json: async () => {
          if (r.nonJson) throw new Error("not json");
          return r.body;
        },
      };
    },
  };
  new Function("self", swSource)(fakeSelf);
  return { listeners, shown, opened, subscribeArgs, calls, routes, state, fakeSelf };
}

function sub(endpoint: string, p256dh: string, auth: string) {
  return { endpoint, toJSON: () => ({ endpoint, keys: { p256dh, auth }, extra: "x" }) };
}

async function dispatch(h: Harness, type: string, extra: Json): Promise<void> {
  const waits: Promise<unknown>[] = [];
  const handler = h.listeners.get(type);
  if (!handler) throw new Error(`no ${type} listener`);
  handler({ ...extra, waitUntil: (p: Promise<unknown>) => waits.push(p) });
  await Promise.all(waits);
}

function pushData(h: Harness, raw: unknown): Promise<void> {
  const data =
    raw === undefined
      ? null
      : {
          json: () => {
            if (typeof raw === "string") return JSON.parse(raw);
            return raw;
          },
        };
  return dispatch(h, "push", { data });
}

function click(h: Harness, url: unknown): Promise<void> {
  let closed = 0;
  const p = dispatch(h, "notificationclick", {
    notification: {
      data: url === undefined ? undefined : { url },
      close: () => {
        closed++;
      },
    },
  });
  return p.then(() => {
    expect(closed).toBe(1);
  });
}

function win(url: string, over: Partial<FakeClient> = {}, log: string[] = [], name = "w"): FakeClient {
  return {
    url,
    focus: async () => {
      log.push(`${name}.focus`);
    },
    navigate: async (u: string) => {
      log.push(`${name}.navigate:${u}`);
    },
    ...over,
  };
}

let h: Harness;
beforeEach(() => {
  h = setup();
});

describe("sw.js listeners", () => {
  it("registers only push, notificationclick and pushsubscriptionchange (no fetch handler)", () => {
    expect([...h.listeners.keys()].sort().join(",")).toBe("notificationclick,push,pushsubscriptionchange");
    expect(h.listeners.has("fetch")).toBe(false);
  });
});

describe("crypto harness", () => {
  it("the harness digest of the fixture endpoint is the fixture fingerprint", async () => {
    const d = await h.fakeSelf.crypto.subtle.digest("SHA-256", new TextEncoder().encode(FIXTURE_ENDPOINT));
    const hex = Array.from(new Uint8Array(d).slice(0, 16))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(hex).toBe(FIXTURE_FP);
  });
});

describe("push", () => {
  const classic = { title: "Ann's birthday", body: "Tomorrow", url: "/#/b/42", tag: "r-1" };
  const declarative = {
    web_push: 8030,
    notification: { title: "Ann's birthday", body: "Tomorrow", navigate: "/#/b/42", tag: "r-1" },
  };

  it("shows a classic payload", async () => {
    await pushData(h, classic);
    expect(h.shown.length).toBe(1);
    expect(h.shown[0].title).toBe("Ann's birthday");
    expect(h.shown[0].options.body).toBe("Tomorrow");
    expect(h.shown[0].options.tag).toBe("r-1");
    expect((h.shown[0].options.data as Json).url).toBe("/#/b/42");
    expect(h.shown[0].options.icon).toBe("/icon-192.png");
    expect(h.shown[0].options.badge).toBe("/badge-96.png");
    expect("renotify" in h.shown[0].options).toBe(false);
  });

  it("shows a declarative payload identically to the classic one", async () => {
    await pushData(h, classic);
    await pushData(h, declarative);
    expect(h.shown.length).toBe(2);
    expect(h.shown[1].title).toBe(h.shown[0].title);
    expect(h.shown[1].options.body).toBe(h.shown[0].options.body);
    expect(h.shown[1].options.tag).toBe(h.shown[0].options.tag);
    expect((h.shown[1].options.data as Json).url).toBe((h.shown[0].options.data as Json).url);
    expect(h.shown[1].options.icon).toBe("/icon-192.png");
    expect(h.shown[1].options.badge).toBe("/badge-96.png");
  });

  it("reads the classic fields when the declarative notification is not an object", async () => {
    await pushData(h, { web_push: 8030, notification: "oops", title: "Plain", body: "B" });
    expect(h.shown[0].title).toBe("Plain");
    expect(h.shown[0].options.body).toBe("B");
  });

  it("falls back for empty data", async () => {
    await pushData(h, undefined);
    expect(h.shown.length).toBe(1);
    expect(h.shown[0].title).toBe("New notification");
    expect("body" in h.shown[0].options).toBe(false);
    expect((h.shown[0].options.data as Json).url).toBe("/");
  });

  it("falls back for non-JSON text", async () => {
    await pushData(h, "not json at all");
    expect(h.shown.length).toBe(1);
    expect(h.shown[0].title).toBe("New notification");
    expect("body" in h.shown[0].options).toBe(false);
  });

  it("falls back for a JSON array", async () => {
    await pushData(h, [1, 2]);
    expect(h.shown.length).toBe(1);
    expect(h.shown[0].title).toBe("New notification");
    expect("body" in h.shown[0].options).toBe(false);
  });

  it("ignores non-string fields and blank titles", async () => {
    await pushData(h, { title: "  ", body: 5, url: {}, tag: 7 });
    expect(h.shown[0].title).toBe("New notification");
    expect("body" in h.shown[0].options).toBe(false);
    expect("tag" in h.shown[0].options).toBe(false);
    expect((h.shown[0].options.data as Json).url).toBe("/");
  });

  it("never makes notifications replace each other", async () => {
    await pushData(h, { title: "a", tag: "t1" });
    await pushData(h, { title: "b", tag: "t2" });
    expect(h.shown.length).toBe(2);
    expect(h.shown[0].options.tag).toBe("t1");
    expect(h.shown[1].options.tag).toBe("t2");
    expect("renotify" in h.shown[0].options).toBe(false);
    await pushData(h, { title: "c" });
    expect("tag" in h.shown[2].options).toBe(false);
  });
});

describe("notificationclick", () => {
  it("focuses and navigates an open window, keeping the fragment", async () => {
    const log: string[] = [];
    h.state.windows = [win(`${ORIGIN}/`, {}, log)];
    await click(h, `${ORIGIN}/#/b/42`);
    expect(log.join("|")).toBe(`w.focus|w.navigate:${ORIGIN}/#/b/42`);
    expect(h.opened.length).toBe(0);
  });

  it("opens a window when none exists", async () => {
    await click(h, `${ORIGIN}/#/b/42`);
    expect(h.opened.join("|")).toBe(`${ORIGIN}/#/b/42`);
  });

  it("resolves a relative url against the origin", async () => {
    await click(h, "/#/b/42");
    expect(h.opened.join("|")).toBe(`${ORIGIN}/#/b/42`);
  });

  it("sends a cross-origin url to the root", async () => {
    await click(h, "https://evil.test/x");
    expect(h.opened.join("|")).toBe(`${ORIGIN}/`);
  });

  it("sends an unparsable url to the root", async () => {
    await click(h, "http://");
    expect(h.opened.join("|")).toBe(`${ORIGIN}/`);
  });

  it("goes to the root when the data has no url", async () => {
    await click(h, undefined);
    expect(h.opened.join("|")).toBe(`${ORIGIN}/`);
  });

  it("ignores windows of another origin", async () => {
    const log: string[] = [];
    h.state.windows = [win("https://other.test/", {}, log)];
    await click(h, `${ORIGIN}/#/b/1`);
    expect(log.length).toBe(0);
    expect(h.opened.length).toBe(1);
  });

  it("falls back to openWindow when navigate is missing", async () => {
    h.state.windows = [win(`${ORIGIN}/`, { navigate: undefined })];
    await click(h, `${ORIGIN}/#/b/42`);
    expect(h.opened.join("|")).toBe(`${ORIGIN}/#/b/42`);
  });

  it("falls back to openWindow when navigate rejects", async () => {
    h.state.windows = [win(`${ORIGIN}/`, { navigate: async () => Promise.reject(new Error("no")) })];
    await click(h, `${ORIGIN}/#/b/42`);
    expect(h.opened.join("|")).toBe(`${ORIGIN}/#/b/42`);
  });

  it("falls back to openWindow when focus rejects before navigate", async () => {
    const log: string[] = [];
    h.state.windows = [win(`${ORIGIN}/`, { focus: async () => Promise.reject(new Error("no")) }, log)];
    await click(h, `${ORIGIN}/#/b/42`);
    expect(log.length).toBe(0);
    expect(h.opened.join("|")).toBe(`${ORIGIN}/#/b/42`);
  });

  it("prefers the focused window over the first", async () => {
    const log: string[] = [];
    h.state.windows = [win(`${ORIGIN}/a`, {}, log, "first"), win(`${ORIGIN}/b`, { focused: true }, log, "second")];
    await click(h, `${ORIGIN}/#/b/42`);
    expect(log.join("|")).toBe(`second.focus|second.navigate:${ORIGIN}/#/b/42`);
  });
});

// Tap trail: the worker's two records. `self.caches` is stubbed per test (the harness fake has none by default).
describe("tap trail", () => {
  const classic = { title: "Ann's birthday", body: "Tomorrow", url: "/#/b/42", tag: "r-1" };
  const declarative = { web_push: 8030, notification: { title: "Ann", body: "B", navigate: "/#/b/42" } };
  const ARRIVED = "/__taptrail/arrived";
  const TAPPED = "/__taptrail/tapped";

  function useCaches() {
    const mem = memoryCaches();
    (h.fakeSelf as unknown as Json).caches = mem.store;
    return mem;
  }
  function record(mem: ReturnType<typeof memoryCaches>, key: string): Json {
    return JSON.parse(mem.entries.get(key) ?? "null") as Json;
  }
  // Calls the handler without awaiting its waitUntil promises (for caches that never answer).
  function fire(type: string, extra: Json): void {
    const handler = h.listeners.get(type);
    if (!handler) throw new Error(`no ${type} listener`);
    handler({ ...extra, waitUntil: () => undefined });
  }
  function pushEvent(raw: unknown): Json {
    return { data: { json: () => raw } };
  }
  function clickEvent(url: string): Json {
    return { notification: { data: { url }, close: () => undefined } };
  }
  const hangingOpen = {
    open: () => new Promise(() => undefined),
  };
  const hangingPut = {
    open: async () => ({ put: () => new Promise(() => undefined) }),
  };

  it("records a classic push as arrived with its kind and link", async () => {
    const mem = useCaches();
    await pushData(h, classic);
    const a = record(mem, ARRIVED);
    expect(a.kind).toBe("classic");
    expect(a.link).toBe("/#/b/42");
    expect(typeof a.at).toBe("string");
    expect(Number.isNaN(Date.parse(a.at as string))).toBe(false);
  });

  it("records a declarative push as arrived with its kind and link", async () => {
    const mem = useCaches();
    await pushData(h, declarative);
    const a = record(mem, ARRIVED);
    expect(a.kind).toBe("declarative");
    expect(a.link).toBe("/#/b/42");
  });

  it("records kind none and an empty link for empty or unparsable data", async () => {
    const mem = useCaches();
    await pushData(h, undefined);
    expect(record(mem, ARRIVED).kind).toBe("none");
    expect(record(mem, ARRIVED).link).toBe("");
    await pushData(h, "not json");
    expect(record(mem, ARRIVED).kind).toBe("none");
  });

  it("records a click as tapped and writes only its own key", async () => {
    const mem = useCaches();
    await click(h, `${ORIGIN}/#/b/42`);
    expect(record(mem, TAPPED).link).toBe("/#/b/42");
    expect([...mem.entries.keys()].join("|")).toBe(TAPPED);
    await pushData(h, classic);
    expect([...mem.entries.keys()].sort().join("|")).toBe(`${ARRIVED}|${TAPPED}`);
  });

  it("stores no host, title, body or endpoint for an absolute url", async () => {
    const mem = useCaches();
    await pushData(h, { title: "SECRETTITLE", body: "SECRETBODY", url: "https://host.example.org/#/b/1", tag: "t" });
    const a = mem.entries.get(ARRIVED) ?? "";
    expect(a.includes("host.example.org") || a.includes("SECRET") || a.includes("https://")).toBe(false);
    expect(record(mem, ARRIVED).link).toBe("/#/b/1");
    await click(h, "https://host.example.org/#/b/1");
    const t = mem.entries.get(TAPPED) ?? "";
    expect(t.includes("host.example.org") || t.includes("https://")).toBe(false);
    // A foreign host is refused by the worker's own same-origin rule, so the trail records the fallback "/".
    expect(record(mem, TAPPED).link).toBe("/");
    await click(h, `${ORIGIN}/?secret=1#/b/1`);
    expect(record(mem, TAPPED).link).toBe("/#/b/1");
    expect((mem.entries.get(TAPPED) ?? "").includes("secret")).toBe(false);
  });

  it("still shows and navigates when caches throws or rejects", async () => {
    (h.fakeSelf as unknown as Json).caches = {
      open: () => {
        throw new Error("sync");
      },
    };
    await pushData(h, classic);
    await click(h, `${ORIGIN}/#/b/42`);
    expect(h.shown.length).toBe(1);
    expect(h.opened.join("|")).toBe(`${ORIGIN}/#/b/42`);
    (h.fakeSelf as unknown as Json).caches = {
      open: async () => ({
        put: async () => {
          throw new Error("put");
        },
      }),
    };
    await pushData(h, classic);
    await click(h, `${ORIGIN}/#/b/42`);
    expect(h.shown.length).toBe(2);
    expect(h.opened.length).toBe(2);
  });

  for (const [name, hanging] of [
    ["open", hangingOpen],
    ["put", hangingPut],
  ] as const) {
    it(`shows the notification and opens a window although the cache ${name} never answers`, async () => {
      (h.fakeSelf as unknown as Json).caches = hanging;
      const order: string[] = [];
      const original = h.fakeSelf.registration.showNotification;
      h.fakeSelf.registration.showNotification = async (title: string, options: Json) => {
        order.push("show");
        return original(title, options);
      };
      fire("push", pushEvent(classic));
      expect(order.join("|")).toBe("show");
      expect(h.shown.length).toBe(1);
      fire("notificationclick", clickEvent(`${ORIGIN}/#/b/42`));
      await vi.waitFor(() => expect(h.opened.join("|")).toBe(`${ORIGIN}/#/b/42`));
    });

    it(`focuses and navigates an open window although the cache ${name} never answers`, async () => {
      (h.fakeSelf as unknown as Json).caches = hanging;
      const log: string[] = [];
      h.state.windows = [win(`${ORIGIN}/`, {}, log)];
      fire("notificationclick", clickEvent(`${ORIGIN}/#/b/42`));
      await vi.waitFor(() => expect(log.join("|")).toBe(`w.focus|w.navigate:${ORIGIN}/#/b/42`));
    });
  }
});

describe("pushsubscriptionchange", () => {
  const rows = {
    destinations: [
      { id: 7, kind: "webhook", label: "hook" },
      { id: 9, kind: "webpush", label: "Pixel", fingerprint: FIXTURE_FP, expired: false },
    ],
  };
  const old = { endpoint: FIXTURE_ENDPOINT };

  function listOk(over: Json = rows) {
    h.routes.set("GET /api/notify/destinations", () => ({ status: 200, body: over }));
  }
  function keyOk(body: unknown = { state: "enabled", public_key: KEY_B64URL }) {
    h.routes.set("GET /api/notify/webpush-key", () => ({ status: 200, body }));
  }
  function postRoute(status = 200) {
    h.routes.set("POST /api/notify/webpush", () => ({ status, body: {} }));
  }
  const posts = () => h.calls.filter((c) => c.path === "/api/notify/webpush" && c.init?.method === "POST");

  it("re-registers with replaces and the row label using newSubscription", async () => {
    listOk();
    postRoute();
    await dispatch(h, "pushsubscriptionchange", {
      oldSubscription: old,
      newSubscription: sub("https://push.example.com/n", "P", "A"),
    });
    expect(posts().length).toBe(1);
    const init = posts()[0].init as Json;
    const body = JSON.parse(init.body as string);
    expect(body.device).toBe("Pixel");
    expect(body.replaces).toBe(9);
    expect(body.subscription.endpoint).toBe("https://push.example.com/n");
    expect(body.subscription.keys.p256dh).toBe("P");
    expect(body.subscription.keys.auth).toBe("A");
    expect("extra" in body.subscription).toBe(false);
    expect((init.headers as Json)["Content-Type"]).toBe("application/json");
    expect(init.credentials).toBe("same-origin");
    expect(init.redirect).toBe("manual");
    expect(h.subscribeArgs.length).toBe(0);
  });

  it("subscribes with the relayed key when newSubscription is absent", async () => {
    listOk();
    keyOk();
    postRoute(201);
    await dispatch(h, "pushsubscriptionchange", { oldSubscription: old });
    expect(h.subscribeArgs.length).toBe(1);
    expect(h.subscribeArgs[0].userVisibleOnly).toBe(true);
    const k = h.subscribeArgs[0].applicationServerKey as Uint8Array;
    expect(k.length).toBe(65);
    expect(k[0]).toBe(4);
    expect(Array.from(k).join(",")).toBe(KEY_BYTES.join(","));
    const body = JSON.parse(posts()[0].init?.body as string);
    expect(body.subscription.endpoint).toBe("https://push.example.com/new");
    expect(body.subscription.keys.p256dh).toBe("NEWP");
    expect(body.subscription.keys.auth).toBe("NEWA");
  });

  it("does nothing without oldSubscription", async () => {
    listOk();
    postRoute();
    await dispatch(h, "pushsubscriptionchange", {});
    expect(h.subscribeArgs.length).toBe(0);
    expect(posts().length).toBe(0);
    expect(h.calls.length).toBe(0);
  });

  it("does nothing when no row matches the old fingerprint", async () => {
    listOk({ destinations: [{ id: 9, kind: "webpush", label: "x", fingerprint: "0".repeat(32), expired: false }] });
    keyOk();
    postRoute();
    await dispatch(h, "pushsubscriptionchange", { oldSubscription: old });
    expect(h.subscribeArgs.length).toBe(0);
    expect(posts().length).toBe(0);
  });

  it("does not subscribe when the key relay is not enabled", async () => {
    listOk();
    keyOk({ state: "disabled" });
    postRoute();
    await dispatch(h, "pushsubscriptionchange", { oldSubscription: old });
    expect(h.subscribeArgs.length).toBe(0);
    expect(posts().length).toBe(0);
  });

  it("makes one POST and no retry on a 404 not_found", async () => {
    listOk();
    h.routes.set("POST /api/notify/webpush", () => ({ status: 404, body: { error: "not_found" } }));
    await dispatch(h, "pushsubscriptionchange", {
      oldSubscription: old,
      newSubscription: sub("https://push.example.com/n", "P", "A"),
    });
    expect(posts().length).toBe(1);
  });

  it("makes no POST when the relayed public_key is missing or not a string", async () => {
    listOk();
    postRoute();
    keyOk({ state: "enabled" });
    await dispatch(h, "pushsubscriptionchange", { oldSubscription: old });
    keyOk({ state: "enabled", public_key: 5 });
    await dispatch(h, "pushsubscriptionchange", { oldSubscription: old });
    expect(h.subscribeArgs.length).toBe(0);
    expect(posts().length).toBe(0);
  });

  it("resolves waitUntil without a POST when pushManager.subscribe rejects", async () => {
    listOk();
    keyOk();
    postRoute();
    h.fakeSelf.registration.pushManager.subscribe = async () => {
      throw new Error("denied");
    };
    await dispatch(h, "pushsubscriptionchange", { oldSubscription: old });
    expect(posts().length).toBe(0);
  });

  it("makes one POST and resolves on a 500 answer", async () => {
    listOk();
    postRoute(500);
    await dispatch(h, "pushsubscriptionchange", {
      oldSubscription: old,
      newSubscription: sub("https://push.example.com/n", "P", "A"),
    });
    expect(posts().length).toBe(1);
  });

  it("stops when the destinations answer is non-200", async () => {
    h.routes.set("GET /api/notify/destinations", () => ({ status: 401, body: {} }));
    keyOk();
    postRoute();
    await dispatch(h, "pushsubscriptionchange", {
      oldSubscription: old,
      newSubscription: sub("https://push.example.com/n", "P", "A"),
    });
    expect(h.subscribeArgs.length).toBe(0);
    expect(posts().length).toBe(0);
  });

  it("stops when the destinations answer is not JSON", async () => {
    h.routes.set("GET /api/notify/destinations", () => ({ status: 200, nonJson: true }));
    postRoute();
    await dispatch(h, "pushsubscriptionchange", {
      oldSubscription: old,
      newSubscription: sub("https://push.example.com/n", "P", "A"),
    });
    expect(h.subscribeArgs.length).toBe(0);
    expect(posts().length).toBe(0);
  });

  it("never rejects waitUntil when fetch throws", async () => {
    h.routes.set("GET /api/notify/destinations", () => "throw");
    await dispatch(h, "pushsubscriptionchange", { oldSubscription: old });
    expect(posts().length).toBe(0);
  });
});
