// The Hono app: platform routes, the `/api` gate, security headers and the request log (fastapi-react `main.py`,
// go-react `server.go`).
//
// Edge note: Cloudflare's Traefik errors middleware replaces 502-504 bodies with the platform down page, so this app
// answers its own failures with 4xx or 500 and never with 502, 503 or 504. No route answers 3xx or 422.
//
// Layers, outermost first: the drain layer (`Connection: close` while shutting down), the security headers, the request
// log, the `/_jobs` adapter, the `/api` gate (no-store, Access, record-member, the HEAD check), then routing. Hono has no
// native 405: a wrong method on a known `/api` path is answered by one explicit `app.all` per table entry, registered
// after the real routes.
import { Hono, type Context } from "hono";
import type { StatusCode } from "hono/utils/http-status";

import { authenticate, HEADER, UNAUTHENTICATED_BODY, UNAUTHENTICATED_CONTENT_TYPE } from "../appplatform/access.js";
import { readCapped } from "../appplatform/body.js";
import type { DeclaredApp } from "../appplatform/declared.js";
import type { Enqueuer } from "../appplatform/enqueue.js";
import { SECURITY_HEADERS } from "../appplatform/headers.js";
import type { JobsHandler } from "../appplatform/jobs.js";
import type { Notifier } from "../appplatform/notifs_flow.js";
import { registerApi } from "./api.js";
import { errorClass, type Log } from "./log.js";
import { isApiPath, jsonError, plainReply } from "./replies.js";
import { decodeRequestPath, serveSpa } from "./spa.js";
import type { AppStore } from "./store.js";

export const RECORD_MEMBER_TIMEOUT_MS = 5000;

export interface Verifier {
  verify(token: string): Promise<string>;
}

/** What the app needs; tests inject fakes. `verifier: null` means every `/api` request is 401 (fail closed). */
export interface Deps {
  verifier: Verifier | null;
  jobs: JobsHandler;
  store: AppStore;
  enqueuer: Pick<Enqueuer, "enqueue" | "enqueueUnique"> | null;
  notifs: Notifier | null;
  declaredApp: DeclaredApp;
  staticDir: string | null;
  clock: () => number;
  /** Monotonic seconds for the rate limiters; when absent they derive seconds from `clock`. */
  monotonic?: () => number;
  log: Log;
  draining: () => boolean;
}

export type AppEnv = { Variables: { email: string } };
export type AppContext = Context<AppEnv>;
export type ApiHandler = (c: AppContext) => Response | Promise<Response>;

/** The one helper every `/api` route is registered through: it records the path and method, then registers the handler. */
export interface ApiRegistrar {
  route(method: string, pattern: string, handler: ApiHandler): void;
}

export interface ApiRouteEntry {
  pattern: string;
  methods: string[];
}

function pathnameOf(c: Context): string {
  try {
    return new URL(c.req.url).pathname;
  } catch {
    return c.req.path;
  }
}

function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** True for any spelling of an `/api` path the router could match: the router's own path, the raw one and the decoded one. */
function isApiRequest(c: Context): boolean {
  const raw = pathnameOf(c);
  return isApiPath(c.req.path) || isApiPath(raw) || isApiPath(decoded(raw));
}

function patternRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/:[A-Za-z_][A-Za-z0-9_]*/g, "[^/]+");
  return new RegExp(`^${escaped}$`);
}

class TimeoutError extends Error {
  constructor() {
    super("timed out");
    this.name = "TimeoutError";
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new TimeoutError());
    }, ms);
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error("rejected"));
      },
    );
  });
}

export function createApp(deps: Deps, extraApiRoutes?: (api: ApiRegistrar) => void): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const table: ApiRouteEntry[] = [];

  // 1. Drain: reads the flag after `await next()`, when the response is produced, so a request that began before
  //    SIGTERM still gets `Connection: close`.
  app.use(async (c, next) => {
    await next();
    if (deps.draining()) c.res.headers.set("Connection", "close");
  });

  // 2. Security headers on every response, including the ones `onError` and `notFound` produce.
  app.use(async (c, next) => {
    await next();
    for (const [name, value] of SECURITY_HEADERS) c.res.headers.set(name, value);
  });

  // 3. The request log: method, path (never the query), status, duration. No email, no header value.
  app.use(async (c, next) => {
    const started = deps.clock();
    await next();
    deps.log(
      `request method=${c.req.method} path=${JSON.stringify(pathnameOf(c))} status=${c.res.status} duration_ms=${Math.max(0, Math.round(deps.clock() - started))}`,
    );
  });

  app.onError((err, c) => {
    deps.log(`request panicked method=${c.req.method} path=${JSON.stringify(pathnameOf(c))} class=${errorClass(err)}`);
    return isApiRequest(c) ? jsonError(c, 500, "internal") : plainReply(c, 500, "internal error\n");
  });

  // The SPA is the fallback for every non-`/api` path no route matched (`/api` keeps its JSON 404 behind the gate).
  const staticDir = deps.staticDir;
  app.notFound((c) => {
    if (isApiRequest(c)) return jsonError(c, 404, "not_found");
    if (staticDir === null) return plainReply(c, 404, "not found\n");
    return serveSpa(staticDir, c.req.method, decodeRequestPath(pathnameOf(c)));
  });

  // /healthz: no auth, no database.
  app.all("/healthz", (c) => {
    if (c.req.method === "GET" || c.req.method === "HEAD") return plainReply(c, 200, "ok\n");
    return plainReply(c, 405, "method not allowed\n", { Allow: "GET, HEAD" });
  });

  // /_jobs: outside Access, the guard and no-store. Every method reaches the handler, which answers its own 404 and 405.
  app.use(async (c, next) => {
    const raw = pathnameOf(c);
    const isJobs = (p: string): boolean => p === "/_jobs" || p.startsWith("/_jobs/");
    if (!isJobs(raw) && !isJobs(decoded(raw))) return next();
    const reply = await deps.jobs.handle(
      c.req.raw.method,
      decoded(raw),
      c.req.header("authorization"),
      async (n) => (await readCapped(c.req.raw.body, n - 1)).bytes,
    );
    return c.newResponse(new Uint8Array(reply.body), reply.status as StatusCode, reply.headers);
  });

  // The /api gate: no-store, then Access (401 without identity), then record-member, then the HEAD check, then routing.
  app.use(async (c, next) => {
    if (!isApiRequest(c)) return next();
    const noStore = (res: Response): Response => {
      res.headers.set("Cache-Control", "no-store");
      return res;
    };
    const auth = await authenticate(deps.verifier, c.req.header(HEADER), { log: deps.log });
    if (!auth.ok) {
      return noStore(c.newResponse(UNAUTHENTICATED_BODY, 401, { "Content-Type": UNAUTHENTICATED_CONTENT_TYPE }));
    }
    c.set("email", auth.email);
    await recordMember(auth.email);
    if (c.req.method === "HEAD" && headRefused(c.req.path)) return noStore(jsonError(c, 405, "method_not_allowed"));
    await next();
    noStore(c.res);
    return undefined;
  });

  /** Record the viewer (idempotent). A failure, a pool checkout timeout included, is logged by class only and never
   *  fails the request; the call is bounded at 5s. */
  async function recordMember(email: string): Promise<void> {
    const viewer = email.trim().toLowerCase();
    if (viewer === "") return;
    try {
      await withTimeout(deps.store.recordMember(viewer), RECORD_MEMBER_TIMEOUT_MS);
    } catch (err) {
      deps.log(`record member failed class=${errorClass(err)}`);
    }
  }

  /** HEAD on an `/api` GET route is a 405 (Hono would otherwise serve it as GET with 200). */
  function headRefused(path: string): boolean {
    return table.some((e) => e.methods.includes("GET") && patternRegExp(e.pattern).test(path));
  }

  const api: ApiRegistrar = {
    route(method, pattern, handler) {
      // The HEAD check and the 405 table understand plain `:param` segments only; anything else would disagree with
      // Hono's router, so it fails at startup.
      if (!/^[A-Za-z0-9_/:.-]+$/.test(pattern) || pattern.includes(":/") || pattern.endsWith(":")) {
        throw new Error("api route pattern is not supported");
      }
      const m = method.toUpperCase();
      let entry = table.find((e) => e.pattern === pattern);
      if (entry === undefined) {
        entry = { pattern, methods: [] };
        table.push(entry);
      }
      if (!entry.methods.includes(m)) entry.methods.push(m);
      app.on(m, pattern, handler);
    },
  };

  // The production /api routes register through `api`. Nothing in production passes the parameter.
  registerApi(api, deps);
  extraApiRoutes?.(api);

  // A wrong method on a known path: JSON 405 behind the gate, never the router's 404.
  for (const entry of table) {
    app.all(entry.pattern, (c) => jsonError(c, 405, "method_not_allowed"));
  }

  return app;
}
