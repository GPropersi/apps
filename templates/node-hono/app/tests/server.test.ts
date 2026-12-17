import { describe, expect, it } from "vitest";

import { AccessRejected, HEADER, Reason } from "../../appplatform/access.js";
import { SECURITY_HEADERS } from "../../appplatform/headers.js";
import { JobsHandler } from "../../appplatform/jobs.js";
import { createApp, type Deps } from "../main.js";

const SECRET = "test-secret-value";

interface Rig {
  deps: Deps;
  logs: string[];
  members: string[];
  state: { draining: boolean; storeFails: boolean; jobCalls: number };
}

function rig(): Rig {
  const logs: string[] = [];
  const members: string[] = [];
  const state = { draining: false, storeFails: false, jobCalls: 0 };
  const funcs = new Map([
    [
      "add-note",
      () => {
        state.jobCalls += 1;
      },
    ],
  ]);
  const deps: Deps = {
    verifier: {
      verify: (token: string) => {
        if (token === "good") return Promise.resolve("Viewer@Example.com");
        if (token === "boom") return Promise.reject(new Error("unexpected"));
        return Promise.reject(new AccessRejected(Reason.INVALID));
      },
    },
    jobs: new JobsHandler(Buffer.from(SECRET), funcs, { log: (l) => logs.push(l) }),
    store: {
      recordMember: (email: string) => {
        if (state.storeFails) return Promise.reject(new Error("db down"));
        members.push(email);
        return Promise.resolve();
      },
      listItems: () => Promise.resolve([]),
      createItem: () => Promise.reject(new Error("not used")),
      searchMembers: () => Promise.resolve([]),
      // Notifs is off in this rig: none of these is reachable.
      notifsTransaction: () => Promise.reject(new Error("not used")),
      phoneState: () => Promise.reject(new Error("not used")),
      getNtfyUserId: () => Promise.reject(new Error("not used")),
      listDestinations: () => Promise.reject(new Error("not used")),
      getOwnDestination: () => Promise.reject(new Error("not used")),
      setOwnDestinationStale: () => Promise.reject(new Error("not used")),
      deleteOwnDestination: () => Promise.reject(new Error("not used")),
    },
    enqueuer: null,
    notifs: null,
    declaredApp: { name: "x", notifs: false, notifsId: "" },
    staticDir: null,
    clock: () => 0,
    log: (l) => logs.push(l),
    draining: () => state.draining,
  };
  return { deps, logs, members, state };
}

function build(r: Rig, withRoutes = true) {
  return createApp(
    r.deps,
    withRoutes
      ? (api) => {
          api.route("GET", "/api/things", (c) => c.json({ email: c.get("email") }));
          api.route("POST", "/api/things", (c) => c.json({ ok: true }));
          api.route("GET", "/api/things/:id", (c) => c.json({ id: c.req.param("id") }));
          api.route("GET", "/api/boom", () => {
            throw new Error("secret detail");
          });
        }
      : undefined,
  );
}

const auth = { [HEADER]: "good" };

describe("platform routes", () => {
  it("answers /healthz without auth", async () => {
    const res = await build(rig()).request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok\n");
  });

  it("answers HEAD /healthz with 200 and POST with 405 plus Allow", async () => {
    const app = build(rig());
    expect((await app.request("/healthz", { method: "HEAD" })).status).toBe(200);
    const post = await app.request("/healthz", { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });

  it("puts the security headers on every response, errors and 404s included", async () => {
    const app = build(rig());
    for (const res of [await app.request("/healthz"), await app.request("/nope"), await app.request("/api/boom", { headers: auth })]) {
      for (const [name, value] of SECURITY_HEADERS) expect(res.headers.get(name)).toBe(value);
    }
  });

  it("answers an unknown non-api path with plain text 404", async () => {
    const res = await build(rig()).request("/nope");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/plain");
  });

  it("sets Connection: close only while draining", async () => {
    const r = rig();
    const app = build(r);
    expect((await app.request("/healthz")).headers.get("connection")).toBeNull();
    r.state.draining = true;
    expect((await app.request("/healthz")).headers.get("connection")).toBe("close");
  });

  it("logs the request without the query string or the identity", async () => {
    const r = rig();
    await build(r).request("/healthz?token=abc", { headers: { [HEADER]: "good" } });
    const line = r.logs.find((l) => l.startsWith("request "));
    expect(line).toContain('path="/healthz"');
    expect(line).not.toContain("abc");
  });
});

describe("/api gate", () => {
  it("is 401 JSON no-store without an identity, and for an unexpected verifier error", async () => {
    const app = build(rig());
    for (const headers of [{}, { [HEADER]: "bad" }, { [HEADER]: "boom" }]) {
      const res = await app.request("/api/things", { headers });
      expect(res.status).toBe(401);
      expect(await res.text()).toBe('{"error":"unauthenticated"}');
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("fails closed when there is no verifier", async () => {
    const r = rig();
    r.deps.verifier = null;
    const res = await build(r).request("/api/things", { headers: auth });
    expect(res.status).toBe(401);
  });

  it("is 401 for an unknown api path and for encoded spellings of /api", async () => {
    const app = build(rig());
    for (const p of ["/api/unknown", "/api", "/%61pi/things", "/api/%2e%2e/api/things"]) {
      expect((await app.request(p)).status).toBe(401);
    }
  });

  it("serves a route with the lowercased identity and no-store, and records the member", async () => {
    const r = rig();
    const res = await build(r).request("/api/things", { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ email: "Viewer@Example.com" });
    expect(r.members).toEqual(["viewer@example.com"]);
  });

  it("answers a missing api route with JSON 404 behind the gate", async () => {
    const res = await build(rig()).request("/api/missing", { headers: auth });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('{"error":"not_found"}');
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("answers a wrong method on a known path with JSON 405", async () => {
    const app = build(rig());
    const res = await app.request("/api/things", { method: "DELETE", headers: auth });
    expect(res.status).toBe(405);
    expect(await res.text()).toBe('{"error":"method_not_allowed"}');
    const param = await app.request("/api/things/7", { method: "PUT", headers: auth });
    expect(param.status).toBe(405);
  });

  it("answers HEAD on an api GET route with 405, not a GET-served 200", async () => {
    const res = await build(rig()).request("/api/things", { method: "HEAD", headers: auth });
    expect(res.status).toBe(405);
  });

  it("answers HEAD without identity with 401 and records no member; with identity 405 and one member", async () => {
    const r = rig();
    const app = build(r);
    const anon = await app.request("/api/things", { method: "HEAD" });
    expect(anon.status).toBe(401);
    expect(anon.headers.get("cache-control")).toBe("no-store");
    expect(r.members).toEqual([]);
    const known = await app.request("/api/things", { method: "HEAD", headers: auth });
    expect(known.status).toBe(405);
    expect(r.members.length).toBe(1);
  });

  it("never answers 502, 503 or 504 when a dependency throws", async () => {
    const r = rig();
    r.state.storeFails = true;
    const app = build(r);
    for (const p of ["/api/things", "/api/boom", "/api/missing"]) {
      const res = await app.request(p, { headers: auth });
      expect([502, 503, 504]).not.toContain(res.status);
    }
  });

  it("adds Connection: close to a thrown-error 500 while draining and nothing otherwise", async () => {
    const r = rig();
    const app = build(r);
    r.state.draining = true;
    const res = await app.request("/api/boom", { headers: auth });
    expect(res.status).toBe(500);
    expect(res.headers.get("connection")).toBe("close");
    r.state.draining = false;
    expect((await app.request("/api/boom", { headers: auth })).headers.get("connection")).toBeNull();
  });

  it("does not fail the request when recording the member fails", async () => {
    const r = rig();
    r.state.storeFails = true;
    const res = await build(r).request("/api/things", { headers: auth });
    expect(res.status).toBe(200);
    expect(r.logs.some((l) => l === "record member failed class=Error")).toBe(true);
  });

  it("answers a throwing handler with JSON 500 and logs the class only", async () => {
    const r = rig();
    const res = await build(r).request("/api/boom", { headers: auth });
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('{"error":"internal"}');
    expect(r.logs.join("\n")).not.toContain("secret detail");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("/_jobs", () => {
  const body = JSON.stringify({ v: 1, run_id: "r1", job: "add-note", trigger: "queue", attempt: 1, queue_id: "q1" });

  it("needs the bearer, outside Access", async () => {
    const r = rig();
    const app = build(r);
    expect((await app.request("/_jobs/add-note", { method: "POST", body })).status).toBe(401);
    const ok = await app.request("/_jobs/add-note", { method: "POST", body, headers: { authorization: `Bearer ${SECRET}` } });
    expect(ok.status).toBe(200);
    expect(r.state.jobCalls).toBe(1);
  });

  it("answers 404 for an undeclared job and 405 for a wrong method", async () => {
    const app = build(rig());
    const headers = { authorization: `Bearer ${SECRET}` };
    expect((await app.request("/_jobs/other", { method: "POST", body, headers })).status).toBe(404);
    const get = await app.request("/_jobs/add-note", { method: "GET", headers });
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
  });

  it("answers a body over 1 MiB with 400, never 413", async () => {
    const big = "x".repeat(1024 * 1024 + 1);
    const res = await build(rig()).request("/_jobs/add-note", {
      method: "POST",
      body: big,
      headers: { authorization: `Bearer ${SECRET}` },
    });
    expect(res.status).toBe(400);
  });

  it("never reads the body for a wrong bearer", async () => {
    const r = rig();
    let reads = 0;
    const real = r.deps.jobs;
    r.deps.jobs = {
      handle: (method, p, authz, readBody) =>
        real.handle(method, p, authz, (n) => {
          reads += 1;
          return readBody(n);
        }),
    } as typeof real;
    const app = build(r);
    const bad = await app.request("/_jobs/add-note", { method: "POST", body: "{}", headers: { authorization: "Bearer wrong" } });
    expect(bad.status).toBe(401);
    expect(reads).toBe(0);
    await app.request("/_jobs/add-note", { method: "POST", body: "{}", headers: { authorization: `Bearer ${SECRET}` } });
    expect(reads).toBe(1);
  });

  it("gives odd job paths fixed replies with no Location", async () => {
    const app = build(rig());
    const headers = { authorization: `Bearer ${SECRET}` };
    for (const p of ["/_jobs", "/_jobs/", "/_jobs//add-note", "/_jobs/add-note/"]) {
      for (const method of ["GET", "POST", "DELETE"]) {
        const res = await app.request(p, { method, headers, body: method === "POST" ? "{}" : undefined });
        expect([404, 405]).toContain(res.status);
        expect(res.headers.get("location")).toBeNull();
      }
    }
  });

  it("does not add Cache-Control no-store (outside the api gate)", async () => {
    const res = await build(rig()).request("/_jobs/add-note", { method: "POST", body });
    expect(res.headers.get("cache-control")).toBeNull();
  });
});
