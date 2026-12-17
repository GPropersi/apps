// Ports fastapi-react `test_notify.py` (itself go-react `notify_test.go`): /api/me with the phone object, no-store, the
// flag-off table, identity normalisation, the test limiter, the store's transaction and lock contract, and the guards
// shared by all eight notify routes.
import { describe, expect, it } from "vitest";

import { BODY_CAP } from "../../appplatform/guard.js";
import { SECURITY_HEADERS } from "../../appplatform/headers.js";
import { normalizeNotifyEmail } from "../api.js";
import { createApp } from "../main.js";
import { Store, type StoreClient, type StorePool } from "../store.js";
import { ApiHarness, EMAIL, JSON_HEADERS } from "./api_harness.js";
import {
  codeOf,
  discordUrl,
  NOTIFY_ROUTES,
  NOTIFY_WRITES,
  noNotifierHarness,
  notifsHarness,
  notifyNoEffect,
  ntfyPost,
  outcome,
  OTHER,
  setUp,
  TEST_COOLDOWN_S,
} from "./notify_helpers.js";

const POOL_TIMEOUT = new Error("couldn't get a connection after 5.00 sec");

describe("GET /api/me", () => {
  it("with notifs disabled has no phone", async () => {
    const res = await new ApiHarness().do("GET", "/api/me");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ email: EMAIL, notifs: false });
  });

  it("with notifs enabled reports a fresh person (no notifs_users row is not set up, never a 500)", async () => {
    const res = await notifsHarness().do("GET", "/api/me");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text.includes('"notifs":true')).toBe(true);
    expect(text.includes('"phone":{"ntfy":false,"destinations":0,"stale_destinations":0}')).toBe(true);
  });

  it("reads the phone state by the normalised email", async () => {
    const hn = notifsHarness();
    hn.db.ntfyUsers.set("user@example.test", "u1");
    const first = hn.db.addDest("user@example.test", 1);
    hn.db.addDest("user@example.test", 2);
    hn.db.mustDest(first).stale = true;
    hn.db.addDest(OTHER, 9, "webhook", "d", "xyz");
    const res = await hn.do("GET", "/api/me", { as: "  User@Example.TEST" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { phone: unknown }).phone).toEqual({ ntfy: true, destinations: 2, stale_destinations: 1 });
  });

  it.each(["failGetNtfy", "failCounts", "checkoutError"] as const)(
    "a phone read failure (%s) still answers 200 and the phone key is absent, not null",
    async (failure) => {
      const hn = notifsHarness();
      hn.db[failure] = failure === "checkoutError" ? POOL_TIMEOUT : new Error("boom");
      const res = await hn.do("GET", "/api/me");
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ email: EMAIL, notifs: true });
      expect(text.includes("phone")).toBe(false);
    },
  );

  it("logs a phone read failure by step and class only", async () => {
    const hn = notifsHarness();
    hn.db.failGetNtfy = new RangeError(`raw error quoting ${EMAIL}`);
    await hn.do("GET", "/api/me");
    const lines = hn.logs.join("\n");
    expect(lines.includes("phone state read failed step=me class=RangeError")).toBe(true);
    expect(lines.includes(EMAIL)).toBe(false);
  });
});

describe("no-store and the flag-off table", () => {
  it("every /api response is no-store", async () => {
    const hn = notifsHarness();
    const big = "p".repeat(BODY_CAP + 1000);
    const cases: Array<[string, string, string, Record<string, string>, string | undefined, boolean]> = [
      ["200", "GET", "/api/me", {}, undefined, true],
      ["201", "POST", "/api/items", JSON_HEADERS, '{"text":"x"}', true],
      ["400", "POST", "/api/items", JSON_HEADERS, "{}", true],
      ["401", "GET", "/api/me", {}, undefined, false],
      ["401 unknown", "GET", "/api/nope", {}, undefined, false],
      ["403", "POST", "/api/items", { ...JSON_HEADERS, Origin: "https://evil.example" }, "{}", true],
      ["404", "GET", "/api/nope", {}, undefined, true],
      ["405", "DELETE", "/api/items", {}, undefined, true],
      ["413", "POST", "/api/items", JSON_HEADERS, big, true],
      ["415", "POST", "/api/items", { "Content-Type": "text/plain" }, "{}", true],
      ["notify 200", "GET", "/api/notify/destinations", {}, undefined, true],
      ["notify 409", "POST", "/api/notify/ntfy/reset", JSON_HEADERS, "{}", true],
    ];
    for (const [name, method, path, headers, body, auth] of cases) {
      const res = await hn.do(method, path, { as: auth ? EMAIL : null, headers, ...(body === undefined ? {} : { body }) });
      expect(res.headers.get("cache-control"), `${name} (${res.status})`).toBe("no-store");
    }
  });

  it.each(NOTIFY_ROUTES)("flag-off table: %s %s is 401 without identity and a JSON 404 with it", async (method, path) => {
    for (const hn of [new ApiHarness(), new ApiHarness({ notifs: false })]) {
      const anon = await hn.do(method, path, { as: null, body: "{}", headers: JSON_HEADERS });
      expect(await outcome(anon)).toEqual([401, "unauthenticated"]);
      const signedIn = await hn.do(method, path, { body: "{}", headers: JSON_HEADERS });
      expect(await outcome(signedIn)).toEqual([404, "not_found"]);
      expect(signedIn.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("flag off: a wrong method and HEAD on the notify paths are JSON 404, never 405", async () => {
    const hn = new ApiHarness();
    for (const [, path] of NOTIFY_ROUTES) {
      for (const method of ["PUT", "PATCH", "HEAD"]) {
        const res = await hn.do(method, path, method === "HEAD" ? {} : { body: "{}", headers: JSON_HEADERS });
        expect(res.status, `${method} ${path}`).toBe(404);
        if (method !== "HEAD") expect(await codeOf(res)).toBe("not_found");
      }
    }
  });

  it("a notifs app without a client registers the routes and answers notify_unavailable", async () => {
    // The flag is on but the notifier is not configured: every notify call fails closed, never a 404.
    const hn = noNotifierHarness();
    hn.db.ntfyUsers.set(EMAIL, "u-1");
    for (const path of ["/api/notify/ntfy", "/api/notify/ntfy/reset", "/api/notify/ntfy/test"]) {
      expect(await outcome(await ntfyPost(hn, path)), path).toEqual([500, "notify_unavailable"]);
    }
  });
});

describe("identity", () => {
  it.each([
    [" A@B.C ", "a@b.c"],
    ["x@y.z", "x@y.z"],
    [" Q@R.S ", "q@r.s"],
  ])("normalizeNotifyEmail(%j) is %j", (raw, want) => {
    expect(normalizeNotifyEmail(raw)).toBe(want);
  });

  it("the test limiter reads the clock late and is created once per app", async () => {
    const hn = notifsHarness();
    await setUp(hn);
    expect(TEST_COOLDOWN_S).toBe(30);
    expect((await ntfyPost(hn, "/api/notify/ntfy/test")).status).toBe(200);
    expect((await ntfyPost(hn, "/api/notify/ntfy/test")).status).toBe(429);
    hn.now += (TEST_COOLDOWN_S + 1) * 1000; // the limiter reads deps.clock when asked, so a later clock is seen
    expect((await ntfyPost(hn, "/api/notify/ntfy/test")).status).toBe(200);
  });
});

/** A recording pool: every statement is kept with its parameters; `failOn` makes the matching statement reject. */
class RecordingPool {
  readonly statements: Array<[string, unknown[]]> = [];
  failOn: string | null = null;
  released: boolean[] = [];

  pool(): StorePool {
    const run = (sql: string, values: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number | null }> => {
      this.statements.push([sql, values]);
      if (this.failOn !== null && sql.startsWith(this.failOn)) return Promise.reject(new Error("statement failed"));
      return Promise.resolve({ rows: [], rowCount: 0 });
    };
    return {
      query: run,
      connect: () => {
        const client: StoreClient = { query: run, release: (destroy) => this.released.push(destroy === true) };
        return Promise.resolve(client);
      },
    };
  }

  verbs(): string[] {
    return this.statements.map(([sql]) => sql.split(" ")[0] ?? "");
  }
}

describe("the real store's transaction and lock contract", () => {
  it("scopes every own-destination statement by the owner's email and the id", async () => {
    const rec = new RecordingPool();
    const store = new Store(rec.pool());
    expect(await store.getOwnDestination(5n, "a@x.y")).toBeNull();
    expect(await store.setOwnDestinationStale(true, 5n, "a@x.y")).toBe(0);
    expect(await store.deleteOwnDestination(5n, "a@x.y")).toBe(0);
    expect(rec.statements.map(([sql]) => sql.includes("email = $2") || sql.includes("email = $3"))).toEqual([true, true, true]);
    expect(rec.statements.map(([, values]) => values)).toEqual([
      ["5", "a@x.y"],
      [true, "5", "a@x.y"],
      ["5", "a@x.y"],
    ]);
  });

  it("takes the person's advisory lock inside BEGIN and COMMIT, and rolls everything back on an error", async () => {
    const rec = new RecordingPool();
    const store = new Store(rec.pool());
    await store.notifsTransaction(async (tx) => {
      await tx.lockNotifsEmail("a@x.y");
      await tx.setNtfyUserId("a@x.y", "u");
    });
    expect(rec.verbs()).toEqual(["BEGIN", "SELECT", "INSERT", "COMMIT"]);
    expect(rec.statements[1]).toEqual(["SELECT pg_advisory_xact_lock(hashtext($1::text))", ["a@x.y"]]);
    rec.statements.length = 0;
    await expect(
      store.notifsTransaction(async (tx) => {
        await tx.lockNotifsEmail("a@x.y");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(rec.verbs()).toEqual(["BEGIN", "SELECT", "ROLLBACK"]);
    expect(rec.released).toEqual([false, false]);
  });

  it("stores the ntfy user id idempotently (ON CONFLICT DO NOTHING) and a following transaction proceeds after a failure", async () => {
    const rec = new RecordingPool();
    const store = new Store(rec.pool());
    await expect(
      store.notifsTransaction(async (tx) => {
        await tx.setNtfyUserId("a@x.y", "u");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const insert = rec.statements.find(([sql]) => sql.startsWith("INSERT"))?.[0] ?? "";
    expect(insert.includes("ON CONFLICT") && insert.includes("DO NOTHING")).toBe(true);
    expect(rec.verbs().at(-1)).toBe("ROLLBACK");
    rec.statements.length = 0;
    await store.notifsTransaction((tx) => tx.lockNotifsEmail("a@x.y"));
    expect(rec.verbs()).toEqual(["BEGIN", "SELECT", "COMMIT"]);
  });

  it("destroys a connection whose ROLLBACK fails instead of returning it to the pool", async () => {
    const rec = new RecordingPool();
    rec.failOn = "ROLLBACK";
    const store = new Store(rec.pool());
    await expect(
      store.notifsTransaction(() => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(rec.released).toEqual([true]);
  });

  it("answers a missing row as null, zero counts and no rows", async () => {
    const store = new Store(new RecordingPool().pool());
    expect(await store.getNtfyUserId("a@b.c")).toBeNull();
    expect(await store.phoneState("a@b.c")).toEqual({ ntfy: false, destinations: 0, stale_destinations: 0 });
    expect(await store.listDestinations("a@b.c")).toEqual([]);
  });

  it("harness self-test: the fake lock serialises the same email and never blocks another person", async () => {
    const hn = notifsHarness();
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const holder = hn.db.notifsTransaction(async (tx) => {
      await tx.lockNotifsEmail("a@x.y");
      held();
      await hold;
    });
    await holding;
    await hn.db.notifsTransaction((tx) => tx.lockNotifsEmail("b@x.y")); // a different email is not blocked
    let got = false;
    const waiter = hn.db.notifsTransaction(async (tx) => {
      await tx.lockNotifsEmail("a@x.y");
      got = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(got).toBe(false); // the same email waits
    release();
    await Promise.all([holder, waiter]);
    expect(got).toBe(true);
  });
});

describe("guards on every notify route", () => {
  it.each(NOTIFY_ROUTES)("%s %s is 401 without identity and never reaches the notifier", async (method, path) => {
    const hn = notifsHarness();
    const res = await hn.do(method, path, { as: null, body: "{}", headers: JSON_HEADERS });
    expect(await outcome(res)).toEqual([401, "unauthenticated"]);
    expect(notifyNoEffect(hn)).toBe(true);
  });

  it("every notify route is 401 behind the real Access gate without a verifier", async () => {
    const hn = notifsHarness();
    const app = createApp({ ...hn.deps, verifier: null });
    for (const [method, path] of NOTIFY_ROUTES) {
      const res = await app.request(path, {
        method,
        headers: { host: "app.example.test", ...JSON_HEADERS, "Cf-Access-Jwt-Assertion": "not-a-jwt" },
        ...(method === "GET" ? {} : { body: "{}" }),
      });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
    expect(notifyNoEffect(hn)).toBe(true);
  });

  const CROSS_SITE: Record<string, [Record<string, string>, number, string]> = {
    "cross-site": [{ Origin: "https://evil.example" }, 403, "cross_site"],
    "fetch metadata": [{ "Sec-Fetch-Site": "cross-site" }, 403, "cross_site"],
    "not json": [{ "Content-Type": "text/plain" }, 415, "unsupported_media_type"],
    "no content type": [{ "Content-Type": "" }, 415, "unsupported_media_type"],
  };

  for (const [method, path] of NOTIFY_WRITES) {
    for (const [name, [extra, status, code]] of Object.entries(CROSS_SITE)) {
      it(`${method} ${path} refuses ${name} without effect`, async () => {
        const hn = notifsHarness();
        const res = await hn.do(method, path, { body: "{}", headers: { ...JSON_HEADERS, ...extra } });
        expect(await outcome(res)).toEqual([status, code]);
        expect(notifyNoEffect(hn)).toBe(true);
      });
    }
  }

  it.each(NOTIFY_WRITES)("%s %s is 413 by known length and when chunked, without effect", async (method, path) => {
    const hn = notifsHarness();
    const big = "p".repeat(BODY_CAP + 1000);
    const known = await hn.do(method, path, { body: big, headers: JSON_HEADERS });
    expect(await outcome(known)).toEqual([413, "too_large"]);
    const raw = new TextEncoder().encode(big);
    const parts: Uint8Array[] = [];
    for (let i = 0; i < raw.length; i += 1000) parts.push(raw.subarray(i, i + 1000));
    const chunked = await hn.drive(path, parts, { method });
    expect(await outcome(chunked)).toEqual([413, "too_large"]);
    expect(notifyNoEffect(hn)).toBe(true);
  });

  for (const [method, path] of NOTIFY_WRITES) {
    it.each(["abc", "-1", "1e3", "+5", "1 2"])(`a garbled content length on ${method} ${path} is 400 bad_request: %j`, async (length) => {
      // The guard maps it for POST and DELETE alike and the app never reads the body.
      const hn = notifsHarness();
      const res = await hn.do(method, path, { body: "{}", headers: { ...JSON_HEADERS, "Content-Length": length } });
      expect(await outcome(res)).toEqual([400, "bad_request"]);
      expect(notifyNoEffect(hn)).toBe(true);
    });
  }

  it("flag on: a wrong method on each of the 8 notify paths is 405 method_not_allowed with identity", async () => {
    const hn = notifsHarness();
    for (const [method, path] of NOTIFY_ROUTES) {
      expect(await outcome(await hn.do("PUT", path, { body: "{}", headers: JSON_HEADERS })), `PUT ${path}`).toEqual([
        405,
        "method_not_allowed",
      ]);
      const wrong = method === "GET" ? "POST" : "GET";
      const other = NOTIFY_ROUTES.some(([m, p]) => m === wrong && p === path);
      if (!other) {
        const res = await hn.do(wrong, path, wrong === "GET" ? {} : { body: "{}", headers: JSON_HEADERS });
        expect(await outcome(res), `${wrong} ${path}`).toEqual([405, "method_not_allowed"]);
      }
    }
    expect(notifyNoEffect(hn)).toBe(true);
  });

  it("flag on: HEAD on GET /api/notify/destinations is 405 and records the viewer; unauthenticated it is 401", async () => {
    const hn = notifsHarness();
    const res = await hn.do("HEAD", "/api/notify/destinations");
    expect(res.status).toBe(405);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect([...hn.db.members]).toEqual([EMAIL]);
    expect((await hn.do("HEAD", "/api/notify/destinations", { as: null })).status).toBe(401);
  });

  it("the notify routes never answer 502, 503 or 504 and carry the headers", async () => {
    const hn = notifsHarness();
    await setUp(hn);
    hn.db.failGetNtfy = new Error("boom");
    hn.db.failCounts = new Error("boom");
    const n = hn.notifier;
    if (n === null) throw new Error("no notifier");
    n.provisionErr = new Error("eof");
    n.resetErr = new Error("eof");
    n.sendErrs = [new Error("eof")];
    for (const [method, path] of NOTIFY_ROUTES) {
      const res = await hn.do(method, path, { body: "{}", headers: JSON_HEADERS });
      expect(res.status >= 502 && res.status <= 504, `${method} ${path}`).toBe(false);
      expect(res.headers.get("cache-control")).toBe("no-store");
      for (const [name, value] of SECURITY_HEADERS) expect(res.headers.get(name), `${method} ${path} ${name}`).toBe(value);
    }
  });

  it("the notify body cap stops pulling at the cap", async () => {
    const hn = notifsHarness();
    const part = new Uint8Array(BODY_CAP / 2 + 400).fill(0x70);
    const res = await hn.drive("/api/notify/ntfy", [part, part, part, part, part, part]);
    expect(res.status).toBe(413);
    expect(hn.pulled).toBeLessThan(6);
  });

  it("a pool timeout is 500 internal on every store-touching notify route", async () => {
    for (const [method, path] of NOTIFY_ROUTES) {
      const hn = notifsHarness();
      hn.db.checkoutError = POOL_TIMEOUT;
      const body = JSON.stringify({ kind: "discord", label: "x", url: discordUrl() });
      const res = await hn.do(method, path, { body: method === "GET" ? undefined : body, headers: JSON_HEADERS });
      expect(await outcome(res), `${method} ${path}`).toEqual([500, "internal"]);
      const n = hn.notifier;
      expect(n !== null && n.provisionCalls === 0 && n.createIn.length === 0 && n.sends.length === 0, `${method} ${path}`).toBe(true);
    }
  });

  it("the route table is exactly what the app registers (flag on) and empty (flag off)", async () => {
    // A wrong method is 405 only on a registered path: the eight, and only the eight.
    const on = notifsHarness();
    const registered: string[] = [];
    for (const [, path] of NOTIFY_ROUTES) {
      if ((await on.do("PATCH", path, { body: "{}", headers: JSON_HEADERS })).status === 405) registered.push(path);
    }
    expect(registered.length).toBe(NOTIFY_ROUTES.length);
    expect((await on.do("PATCH", "/api/notify/other", { body: "{}", headers: JSON_HEADERS })).status).toBe(404);
    expect((await on.do("PATCH", "/api/notify/ntfy/extra", { body: "{}", headers: JSON_HEADERS })).status).toBe(404);
    const off = new ApiHarness();
    for (const [, path] of NOTIFY_ROUTES) {
      expect((await off.do("PATCH", path, { body: "{}", headers: JSON_HEADERS })).status).toBe(404);
    }
  });
});
